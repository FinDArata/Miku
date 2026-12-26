// The island: DOM shell, sizing animation, Mochi placement, mouse handling.
// Mirrors IslandRootView.swift + IslandWindowController.swift.

import { Tracked, Spring, clamp } from "../core/anim";
import { Bridge, IS_TAURI, onDragDrop, onEvent } from "../core/bridge";
import {
  CLOSED_BOT_D, CLOSED_H, CLOSED_PAD, closedContent, closedIsland, closedWidth, compactClock, type ClosedContent,
} from "../core/closed";
import {
  COMPACT_W, EXPANDED_CORNER, EXPANDED_W, NOTCH_W, PANEL_H, PANEL_W,
  ROUNDED_CORNER, STAGE_CORNER, STAGE_H, STRIP_CORNER, VIEW_LAYOUTS, botGlowColor, botGlowOpacity, botPosition,
  islandSize,
  QUESTION_PICKER_H,
  type BotEmoteName, type IslandMode, type IslandViewName,
} from "../core/layout";
import { Sound } from "../core/sound";
import { State, mikuStill, type Ritual } from "../core/state";
import { withMode } from "../core/approval-modes";
import * as Soon from "../core/soon";
import { SPOTIFY_ID, Spotify, islandDances, desktopDances, spotifyPosition, type SpotifyState } from "../core/spotify";
import { chibiArms, drawChibi } from "../mochi/chibi";
import { applyChoice, cachedSong, fetchSong, hasChoice, knownMissing, type LyricsChoice } from "../lyrics/fetch";
import { instrumentalAt, lineIndexAt, nextSungLine, sungFraction, type Song } from "../lyrics/lrc";
import { ensureJapaneseTokenizer, japaneseReady, languageOfLines, romanizeMixed } from "../lyrics/romanize";
import { looksLikeSong } from "../lyrics/song";
import { holdStillUp, pauseGrace, takeoverState } from "../lyrics/state";
import { BotEngine, hexToRGB } from "../mochi/engine";
import { Ambient, ambientFor } from "../mochi/ambient";
import { Greeting } from "../mochi/greeting";
import { bandStats } from "../mochi/music";
import { skyTint, type SkyTint } from "../mochi/sky";
import { BREAK_AFTER_MS, BreakTracker } from "../mochi/session";
import { miniBotCount, syncMiniBotStates, tickMiniBots } from "../mochi/minibots";
import { SeasonCache, VariantCache, parseOutfit, parseVariant, resolveVariantNow } from "../mochi/wardrobe";
import { ctx2d } from "../core/canvas";
import { Catch } from "../views/catch";
import { Shelf } from "../core/shelf";
import { dominantPct, planColor } from "../core/plan";
import { language, t, tl } from "../i18n/i18n";
import { claudeCompactPillVisible, closePlanCard, openPlanColor, planCardOpen } from "../views/usage";
import { buildHeader, buildViews, type ViewActions, type ViewHost } from "../views/views";
import { h, svg } from "../views/dom";
import { ICONS } from "../views/icons";
import { IslandStateMachine } from "./fsm";
import { NOTICE_W, Notices } from "./notices";
import { RIBBON_CLOSE, RIBBON_IN_MS, RIBBON_OPEN, RIBBON_OUT_MS, mikuPlace, mikuSway, stripOpen, stripProgress } from "./ribbon";
import type { WhatsNewRelease } from "../whats-new/whats-new";
import { openDeckOn } from "../views/deck";
import { refreshHookPills } from "./integrations";
import { restoreAlertFocus } from "./hooks";
import { DesktopLink } from "./desktop";
import type { ViewCommand } from "./shortcuts";
import { DRAG_THRESHOLD } from "../mochi/desktop-logic";
import { Updates } from "./update";
import { UPDATE_BLUE, showsUpdateHint } from "../whats-new/whats-new";

const BOT_OVERHANG = 40;
const UPDATE_BLUE_RGB = hexToRGB(UPDATE_BLUE);
const CLAUDE_DESKTOP_ID = "agent_claude-desktop";
/** Extra canvas on each side of Mochi, for the witch hat's brim and the Santa hat's tip. */
const BOT_SIDE = 24;
/** Same margin as the Rust hit test (src-tauri/src/island.rs). */
const HIT_MARGIN = 14;

/** The three views the drop sequence owns; leaving them stops the engine. */

/** Seconds between the drop and the moment the progress bar starts filling. */

/** The synth strip (closed island, "mochi" style): Miku's centre from the left
 *  edge, and what it adds to closedWidth's 2×CLOSED_PAD so the island hugs its
 *  content: style.css pads it 32 (her head) + 4, the equaliser is 33 + a 7 gap. */
const SYNTH_BOT_X = 16;
const SYNTH_HEAD = 32 + 4 - 2 * CLOSED_PAD;
const SYNTH_EXTRA = SYNTH_HEAD + 33 + 7;
/** How often the stage re-reads the sung line and its clock, in ms (Miku has her own frame loop). */
/** Room for one row of the sung line (style.css #lyrics-pill .ms-main), less a few px of slack. */
const STAGE_LINE_W = 258;
const LYRICS_TICK_MS = 200;

/** How long after a words-less answer the same track may be asked again, in ms.
 *  LRCLIB answers 503 in busy minutes, and that answer must not blank the pill
 *  for the rest of the song. */
const LYRICS_RETRY_MS = 20_000;

/** The compact island's clock shares the notch with Miku's head (style.css pads it
 *  50px from the left) and, when shown, the Claude plan gauge on the right. The
 *  gauge's inset and the air kept between them decide how much room the clock has;
 *  island.ts measures the text against that instead of letting it spill out. */
const COMPACT_CLOCK_LEFT = 50;
const COMPACT_PLAN_RIGHT = 12;
const COMPACT_CLOCK_GAP = 8;

const modeOrder = (m: IslandMode) => (m === "hidden" ? 0 : m === "compact" ? 1 : 2);

export class Island {
  readonly fsm = new IslandStateMachine();
  /** Mochi on the desktop: his life cycle and the drag out of the island. */
  readonly desktop: DesktopLink;

  private root: HTMLElement;
  private islandEl!: HTMLElement;
  private clipEl!: HTMLElement;
  private bodyEl!: HTMLElement;
  private contentEl!: HTMLElement;
  private viewsEl!: HTMLElement;
  private botCanvas!: HTMLCanvasElement;
  private botGlow!: HTMLElement;
  private greetingCanvas!: HTMLCanvasElement;
  private clockEl!: HTMLElement;
  private clockTimer?: number;
  private clockCtx: CanvasRenderingContext2D | null = null;
  /** How wide a line of the compact clock is in the island's own font. */
  private clockTextWidth(text: string): number {
    if (!this.clockCtx) this.clockCtx = document.createElement("canvas").getContext("2d");
    const ctx = this.clockCtx;
    if (!ctx) return 0;
    const cs = getComputedStyle(this.clockEl);
    // Always measured at the base 12px face so the .tight fallback cannot flip-flop.
    ctx.font = `${cs.fontStyle} ${cs.fontWeight} 12px ${cs.fontFamily}`;
    return Math.max(...text.split("\n").map((line) => ctx.measureText(line).width));
  }
  /** The closed island's one line (core/closed.ts), and what it last showed. */
  private closedEl!: HTMLElement;
  private closedDot!: HTMLElement;
  private closedText!: HTMLElement;
  private closedEq!: HTMLElement;
  /** How many files wait on the shelf (views/deck.ts's Shelf page), in teal. */
  private closedShelf!: HTMLElement;
  private closedKey = "";
  /** Width of the closed island for what it shows now. */
  private closedW = 120;
  /** Mochi's little life in the closed island: where he looks, and until when
   *  the loop runs for what he is doing (a blink, a glance). */
  private closedLook = { x: 0, y: 0 };
  private closedAwakeUntil = 0;
  private closedLife: number | null = null;
  /** The size the window was last folded to, so a new one is only sent on a change. */
  private collapsedTo = { w: 0, h: 0 };
  /** The news ribbon and the waiting request's flag (island/notices.ts). */
  private notices!: Notices;
  private countdown!: HTMLElement;
  private countdownKey = "";
  private compactPlan!: HTMLElement;
  private compactPlanDot!: HTMLElement;
  private compactPlanLabel!: HTMLElement;
  private wakeStrip!: HTMLElement;
  private lyricsPill!: HTMLElement;
  private lyricsSong: Song = { timed: [], plain: [] };
  private lyricsKey = "";
  /** A page that is not a song has taken the session while the song kept
   *  playing (a paused tab, a glance): the words stay up, frozen. Only a song
   *  that was heard playing earns this — see lyricsActive. */
  private lyricsFeedHold = false;
  /** When that takeover started: the hold lasts HOLD_MAX_MS at most. */
  private lyricsFeedSince: number | null = null;
  /** Whether the song whose words are on stage has been heard playing. A tab
   *  met already paused (a video left on pause, a page that never started) has
   *  not: it earns no grace and its words never appear. */
  private lyricsPlayed = false;
  /** The position of the song's own clock at its last draw, so a hold shows the
   *  line it reached instead of reading another player's timeline. */
  private lyricsLastAt = 0;
  /** A song whose words could not be had: the key and when to ask again. */
  private lyricsRetryKey = "";
  private lyricsRetryAt = 0;
  private lyricsLoading = false;
  private lyricsGeneration = 0;
  private lyricsTicker: number | null = null;
  /** The line the pill shows now, and the words already romanized for it. */
  private lyricsShownKey = "";
  private lyricsRomanized = new Map<number, string>();

  private header!: ViewHost;
  private views!: Map<IslandViewName, ViewHost>;
  /** Each drop gets a number, so a slow copy from an older one is ignored. */
  private dropId = 0;

  private width = new Tracked(NOTCH_W);
  private height = new Tracked(0);
  private radius = new Tracked(ROUNDED_CORNER);
  /** Where the springs are headed: the DOM lays out here while they run. */
  private sizeTarget = { w: NOTCH_W, h: 0, r: ROUNDED_CORNER };
  private botCx = new Spring(46);
  private botCy = new Spring(16);
  private botSize = new Spring(10);

  private engine = new BotEngine();
  /** The music watch's last asked state, so Rust hears of changes only. */
  private musicWatch: boolean | null = null;
  /** The last `--beat` value written, so the style write is sparse. */
  private lastBeat = -1;
  /** The hour's light, remembered so the clock is read once an hour. */
  private skyHour = -1;
  private skyValue: SkyTint = { rgb: [1, 1, 1], strength: 0 };
  /** The working-session clock (a break worth mentioning) and when it last ran. */
  private breakTracker = new BreakTracker();
  private breakCheckedAt = 0;

  /** The hour's light (sky.ts), read once an hour. */
  private skyNow(): SkyTint {
    const h = new Date().getHours();
    if (h !== this.skyHour) {
      this.skyHour = h;
      this.skyValue = skyTint(h);
    }
    return this.skyValue;
  }
  /** The weather behind the island's content (Snow/Sakura); classic has none. */
  private ambientCanvas = h("canvas", { id: "ambient-canvas" });
  private ambient = new Ambient(this.ambientCanvas);
  private greeting = new Greeting();
  private greetingShown = false;
  /** Until when the greeting's hologram still shrinks into the notch after the greeting view. */
  private holoUntil = 0;
  /** The hologram is on screen: the greeting, or its shrink into the notch. */
  private get holo(): boolean {
    return (State.mode === "expanded" && State.view === "greeting") || performance.now() < this.holoUntil;
  }
  private seasons = new SeasonCache();
  /** "auto" → which Miku the season dresses her as, remembered for the day. */
  private variants = new VariantCache();

  private running = false;
  private lastFrame = 0;
  private dirty = true;
  private canvasPx = 0;
  private botLeftKey = "";
  private botTopKey = "";
  /** The pixel ratio Mochi's bitmap was sized for: it changes with the monitor. */
  private canvasDpr = 0;
  /** The drawing context of that bitmap; it survives a resize. */
  private botCtx: CanvasRenderingContext2D | null = null;
  /** What the glow was last drawn as, so an unchanged frame writes nothing. */
  private glowKey = "";
  private glowVisible = false;

  // Rust starts the window at full size so the launch greeting has room.
  private collapsed = false;
  private collapseTimer: number | null = null;
  private wasInIsland = false;
  /** The pointer, settled, on the lyrics ribbon; and whether the strip is open. */
  private ribbonPointer = false;
  private ribbonOpen = false;
  private ribbonTimer: number | null = null;
  /** A reply is being typed in a card (WhatsApp): the island stays open. */
  private holdingOpen = false;
  /** Last shape handed to Rust for the click-through test. */
  private pushedRect = { x: -1, y: -1, w: -1, h: -1 };

  // Bot hover → love (IslandWindowController.botHoverIn)
  private botHovering = false;
  private botHoverTimer: number | null = null;
  private lastLoveTime = 0;
  private botHoverStart = { x: 0, y: 0 };

  /** The launch greeting ended: What's New and the briefing may show. */
  onGreetingDone: (() => void) | null = null;

  /** Where a press on Mochi started: moving past DRAG_THRESHOLD drags him out. */
  private botPress: { x: number; y: number } | null = null;

  /** The next reveal from hidden makes no peek (music starting, as on macOS). */
  private silentReveal = false;

  /** Drop sequence bookkeeping: last tick played, and whether the ✓ has fired. */

  constructor(root: HTMLElement) {
    this.root = root;
    this.desktop = new DesktopLink({
      reveal: () => this.reveal(),
    });
    this.build();
    this.wireFsm();
    this.wireInput();
    this.greeting.onComplete = () => {
      this.fsm.greetComplete();
      this.onGreetingDone?.();
    };
    State.subscribe(() => {
      this.dirty = true;
      // The card follows the request: answered, expired or withdrawn, it goes;
      // the next in line takes its place.
      const onCard = this.notices?.requestOnCard;
      if (onCard != null && onCard !== State.pendingApproval?.requestId) this.showRequest(false);
      this.syncLyricsPill(Spotify.state).catch(() => undefined);
      this.ensureRunning();
    });
    void onEvent<LyricsChoice>("lyrics-choice", (choice) => this.onLyricsChoice(choice));
  }

  /** The request has its answer: the card goes and the session carries on. */
  private closeApproval() {
    State.endApproval();
    if (State.pendingApproval) {
      const view = State.pendingApproval.questions ? "question" : "approval";
      this.setView(view);
      Sound.play(view);
      return;
    }
    this.fsm.pinned = false;
    // The card was a notice: a folded island stays folded.
    this.showRequest(false);
    if (State.mode === "expanded") this.setView(State.defaultView());
  }

  /**
   * The waiting permission or question comes down from the notch as a card
   * that stays until it is answered (island/notices.ts; the mockup is
   * docs/mockups/notch-prototype.html). None waiting: the card goes. `force`
   * brings back one folded with Later. An open island folds for it first.
   */
  showRequest(force = true) {
    const req = State.pendingApproval;
    if (req && force && State.mode === "expanded") {
      this.fsm.pinned = false;
      this.fsm.forceHidden();
    }
    this.notices.request(req, force);
  }

  /** The permission and question views are cards from the notch now: true when this view was one. */
  private takesRequest(view: IslandViewName): boolean {
    if (view !== "approval" && view !== "question") return false;
    if (State.pendingApproval) this.showRequest(true);
    // A question with nothing to pick from is answered in the terminal.
    else this.notices.askedInTerminal(State.focusTask);
    return true;
  }

  /**
   * Folds a card that is waiting for an answer down to the compact island,
   * without answering it (Mac #290). Nothing is decided: the request keeps
   * waiting, the island stays on screen, and opening it shows the card again.
   */
  foldApproval() {
    if (!State.pendingApproval || State.mode !== "expanded") return;
    State.isPinned = true;
    this.fsm.pinned = true;
    this.fsm.forcePetit();
  }

  // ── DOM ─────────────────────────────────────────────────────────────────────

  private build() {
    const actions: ViewActions = {
      poked: () => this.engine.poke,
      setView: (v) => this.setView(v),
      collapse: () => this.collapse(),
      foldApproval: () => this.foldApproval(),
      setFocus: (id) => {
        State.setFocus(id);
        // Another slide: a two-note chime (scripts/gen-sounds.mjs).
        Sound.play("slide");
        // A pill with a waiting request opens on its card: going back to it
        // after looking at another pill brings the card up again.
        const req = State.pendingApproval;
        if (req?.pillId === id) this.setView(req.questions ? "question" : "approval");
      },
      openTerminal: () => {
        const task = State.focusTask;
        // Sessions from the Claude desktop app live there, not in a terminal.
        if (task?.id === CLAUDE_DESKTOP_ID) void Bridge.openClaudeDesktop();
        else void Bridge.openSession(task?.sessionId ?? null, task?.sessionCwd ?? null);
      },
      // The ↗ button — same targets as openAgentTarget() on macOS.
      openTarget: () => {
        const task = State.focusTask;
        if (!task) return;
        const urls: Record<string, string> = {
          integration_resend: "https://resend.com/emails",
          integration_vercel: "https://vercel.com/dashboard",
          integration_github: "https://github.com/pulls",
          integration_stripe: "https://dashboard.stripe.com/payments",
          integration_notion: "https://notion.so",
          integration_calcom: "https://app.cal.com/bookings",
          // No WhatsApp app to bring forward here as on the Mac: WhatsApp Web, in the browser.
          integration_whatsapp: "https://web.whatsapp.com",
        };
        if (task.id === CLAUDE_DESKTOP_ID) void Bridge.openClaudeDesktop();
        else if (task.id === "integration_claude" || task.sessionId) {
          void Bridge.openSession(task.sessionId ?? null, task.sessionCwd ?? null);
        } else if (task.id === "integration_n8n") void Bridge.openN8n();
        else if (task.id === "integration_gitea") void Bridge.openGitea();
        else if (task.id === SPOTIFY_ID) void Bridge.spotifyOpen();
        else if (urls[task.id]) void Bridge.openUrl(urls[task.id]);
      },
      openUrl: (url) => {
        if (url) void Bridge.openUrl(url);
      },
      decide: (d) => {
        const req = State.pendingApproval;
        void Bridge.log(`decide ${d} req=${req?.requestId ?? "none"}`);
        if (!req) return;
        Sound.play(d === "deny" ? "blip" : "approve");
        void Bridge.approvalDecision(req.requestId, d);
        this.closeApproval();
      },
      rememberApproval: () => {
        // The card's Always: this tool asks no more — the same switch as
        // Settings → Agents → Approvals, flipped from where the ask happened.
        const req = State.pendingApproval;
        if (!req) return;
        State.settings.approvalModes = withMode(State.settings.approvalModes ?? {}, req.tool, "always");
        void Bridge.approvalModesSet(State.settings.approvalModes);
        this.engine.triggerEmote("proud", 1.6);
      },
      answer: (answers) => {
        const req = State.pendingApproval;
        if (!req) return;
        Sound.play("approve");
        void Bridge.approvalAnswer(req.requestId, answers);
        this.closeApproval();
      },
      answerInTerminal: () => {
        const req = State.pendingApproval;
        if (!req) return;
        Sound.play("blip");
        void Bridge.approvalDecline(req.requestId);
        this.closeApproval();
      },
      toggleSound: () => {
        State.settings.soundEnabled = !State.settings.soundEnabled;
        Sound.setEnabled(State.settings.soundEnabled);
        void Bridge.saveSettings(State.settings);
        State.notify();
      },
      openSettingsWindow: () => void Bridge.openSettingsWindow(),
      toggleSlide: (id) => {
        State.toggleIntegration(id);
        void Bridge.saveSettings(State.settings);
        Sound.play("blip");
      },
      blip: () => Sound.play("blip"),
      keyboard: (on) => {
        if (on) void Bridge.focusWindow(true);
        else if (State.mode === "expanded") void Bridge.focusWindow(false);
      },
      holdOpen: (on) => {
        if (this.holdingOpen === on) return;
        this.holdingOpen = on;
        if (on) {
          this.fsm.pinned = true;
          this.fsm.cancelTimers();
        } else {
          this.fsm.pinned = State.isPinned || State.pendingApproval != null;
          if (!this.fsm.pinned && !this.wasInIsland && this.fsm.state === "home") this.fsm.mouseLeft();
        }
      },
    };

    this.wakeStrip = h("div", { id: "wake-strip" });
    this.lyricsPill = h("div", { id: "lyrics-pill" });
    this.lyricsPill.hidden = true;
    // Right-click is the card's own: detach it from the top edge. It must not
    // also reach the island's press handler, which would open the card first.
    this.lyricsPill.addEventListener("mousedown", (e) => {
      if (e.button === 2) e.stopPropagation();
    });
    this.lyricsPill.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      void Bridge.lyricsSetPlacement("floating");
    });
    this.closedDot = h("span", { class: "dot" });
    this.closedText = h("span", { class: "text" });
    // The synth strip's equaliser: five bars, moved by CSS while something plays or works.
    this.closedEq = h("span", { class: "eq" }, h("i"), h("i"), h("i"), h("i"), h("i"), h("i"), h("i"));
    this.closedShelf = h("span", { class: "shelf" });
    this.closedEl = h("div", { id: "island-closed" }, this.closedEq, this.closedDot, this.closedText, this.closedShelf);
    this.botGlow = h("div", { id: "bot-glow" });
    this.botCanvas = h("canvas", { id: "bot-canvas" });
    this.greetingCanvas = h("canvas", { id: "greeting-canvas" });
    this.clockEl = h("div", { id: "island-clock" });
    this.countdown = h("div", { id: "countdown" });
    this.compactPlanDot = h("i", { class: "compact-plan-dot" });
    this.compactPlanLabel = h("span", { class: "compact-plan-label" });
    this.compactPlan = h(
      "button",
      {
        id: "compact-plan",
        title: tl("Claude plan usage"),
        onmousedown: (e) => {
          e.stopPropagation();
        },
        onclick: (e) => {
          e.stopPropagation();
          const me = e as MouseEvent;
          if (me.button === 0) this.openClaudePlan();
        },
      },
      this.compactPlanDot,
      this.compactPlanLabel,
    );

    this.header = buildHeader(actions);
    this.views = buildViews(actions);
    this.viewsEl = h("div", { id: "views" });
    for (const v of this.views.values()) this.viewsEl.append(v.el);
    this.contentEl = h("div", { id: "content" }, this.header.el, this.viewsEl);


    this.clipEl = h(
      "div",
      { id: "island-clip" },
      this.ambientCanvas,
      this.contentEl,
    );
    // The body is laid out at the island's final size and never scaled: the
    // shell around it resizes, so Miku and the text keep their shape in flight.
    this.bodyEl = h(
      "div",
      { id: "island-body" },
      this.clipEl,
      this.botGlow,
      this.botCanvas,
      this.compactPlan,
      this.clockEl,
      this.closedEl,
      this.countdown,
    );
    // The greeting's canvas sits on the shell, not in the body: the body takes
    // the island's final size at once, and its clip would cut the hologram to
    // the notch before she has shrunk into it. The shell clips nothing.
    this.islandEl = h("div", { id: "island" }, this.bodyEl, this.greetingCanvas);

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.greetingCanvas.width = Math.round(EXPANDED_W * dpr);
    this.greetingCanvas.height = Math.round(150 * dpr);
    this.greetingCanvas.style.width = `${EXPANDED_W}px`;
    this.greetingCanvas.style.height = "150px";

    this.notices = new Notices({
      openApproval: () => this.alert(State.pendingApproval?.questions ? "question" : "approval"),
      openAgents: (agentId) => {
        openDeckOn("agents", agentId);
        this.setView("overview");
      },
      openCalendar: () => {
        openDeckOn("calendar");
        this.setView("overview");
      },
      relayout: () => {
        this.syncRibbon();
        if (State.mode === "hidden") this.sendCollapsedSize(true);
        this.pushIslandRect(true);
        this.applyGeometry();
      },
      request: actions,
    });
    this.root.append(this.wakeStrip, this.islandEl, this.notices.noticeEl, this.notices.flagEl);
    this.bodyEl.append(this.lyricsPill);
    this.applyGeometry();
  }

  // ── FSM ─────────────────────────────────────────────────────────────────────

  private wireFsm() {
    this.fsm.homeToPetitDelay = State.settings.autoCloseInterval;
    this.fsm.openOnHover = State.settings.openOnHover;
    this.fsm.onTransition = (from, to) => {
      // The greeting is over, however it ended: back to his desktop spot.
      if (from === "miku" && to !== "miku") this.desktop.launch();
      switch (to) {
        case "hidden":
          this.setMode("hidden");
          break;
        case "petit":
          if (from === "hidden" && !this.silentReveal) Sound.play("peek");
          this.setMode("compact");
          if (from === "miku") State.view = this.openingView();
          if (!this.wasInIsland) this.fsm.mouseLeft();
          break;
        case "home":
          this.expand(this.openingView());
          // The countdown arms only when the pointer is elsewhere. While the
          // island was folded the poll was parked, so wasInIsland is stale —
          // the DOM's own hover state says where the pointer really is.
          if (!this.wasInIsland && !this.pointerOver()) this.fsm.mouseLeft();
          // Hooks may have been installed in a terminal since: the idle cards
          // say so on the next open, without polling while the island is shut.
          void refreshHookPills();
          break;
        case "miku":
          this.expand("greeting");
          this.greeting.start();
          break;
      }
      if (from === "miku" && (to === "petit" || to === "hidden")) this.landGreeting();
      State.notify();
    };
  }

  launch() {
    this.fsm.launch();
  }

  /**
   * The greeting folded: the hologram shrinks into the island it folds into, on
   * the greeting canvas, while the (still transparent) island closes around it.
   * The island takes over once she has landed, drawn exactly where the canvas
   * left her: same size, same fill, her face at the bot's own spot.
   */
  private landGreeting() {
    const s = this.targetSize();
    this.updateBotTargets();
    const hidden = State.mode === "hidden";
    const face = !hidden || closedIsland(State.settings.closedIsland) === "mochi"
      ? { x: this.botCx.target, y: s.h / 2, r: (this.botSize.target * 0.6) / 2 }
      : null;
    this.greeting.interrupt({
      w: hidden && !this.closedShows ? 0 : s.w,
      h: s.h,
      r: s.r,
      face,
      // As style.css paints #island, compact and closed.
      fill: hidden ? ["#0a0f1a", "#121a2b"] : ["#0d1322", "#18213a"],
    });
    this.holoUntil = performance.now() + Greeting.COLLAPSE * 1000 + 40;
    window.setTimeout(() => State.notify(), Greeting.COLLAPSE * 1000 + 60);
  }

  // ── Mode / view ─────────────────────────────────────────────────────────────

  private setMode(mode: IslandMode) {
    const prev = State.mode;
    if (mode === prev) return;
    State.mode = mode;
    // The stylesheet dresses the open island as a stage (style.css, "Stage").
    this.islandEl.dataset.mode = mode;
    if (mode === "expanded") Sound.play("open");
    if (prev === "expanded") {
      Sound.play("close");
      // A folded card is still waiting: it keeps the island pinned.
      if (!State.pendingApproval) State.isPinned = false;
      // A request the open island covered comes back down (unless Later folded it).
      else window.setTimeout(() => this.showRequest(false), 0);
      void Bridge.focusWindow(false);
      // Another pill's alert borrowed the front: the pill you had comes back (Mac).
      restoreAlertFocus();
    }
    if (mode !== "expanded") {
      closePlanCard();
      this.engine.resetMorph();
    }
    // Folding all the way: the closed island's width for what it will show.
    if (mode === "hidden") this.updateClosed();
    else this.closedEl.classList.remove("on");
    this.scheduleClosedLife();
    this.updateWindowCollapsed();
    this.animateGeometry(modeOrder(mode) < modeOrder(prev));
    // The lyric lines belong to the compact pill alone: an open card, a hidden
    // island and the drop sequence all step over them.
    this.refreshLyricsPill();
    State.notify();
  }

  /** Click on compact plan gauge: opens the Claude plan card on the overview. */
  openClaudePlan() {
    Sound.resume();
    State.lastActivity = performance.now();
    this.fsm.userInteracted();
    State.planDetailIsCodex = false;
    State.showingPlanDetail = true;
    this.fsm.forceHome();
    this.expand("overview");
    State.notify();
  }

  expand(view: IslandViewName) {
    if (this.takesRequest(view)) return;
    if (view !== "overview") closePlanCard();
    State.view = view;
    if (State.mode !== "expanded") this.setMode("expanded");
    else this.animateGeometry(false);
    State.lastActivity = performance.now();
    State.notify();
  }

  setView(view: IslandViewName) {
    if (this.takesRequest(view)) return;
    if (view !== "overview") closePlanCard();
    if (State.mode !== "expanded") {
      this.fsm.forceHome();
      State.view = view;
      this.animateGeometry(false);
      State.notify();
      return;
    }
    const grew = VIEW_LAYOUTS[view].height >= VIEW_LAYOUTS[State.view].height;
    State.view = view;
    State.lastActivity = performance.now();
    this.animateGeometry(!grew);
    State.notify();
  }

  collapse() {
    // A waiting card is only ever folded, never dropped by a close.
    if (State.pendingApproval) {
      this.foldApproval();
      return;
    }
    State.isPinned = false;
    this.fsm.pinned = false;
    // Drive the state machine rather than the mode: setting the mode behind its
    // back left it thinking the island was still open, and a click on the compact
    // island then did nothing — the island could never be reopened.
    this.fsm.forcePetit();
  }

  /** Alert from the hook server: open on this view. Pinned alerts never auto-close. */
  alert(view: IslandViewName) {
    if (this.takesRequest(view)) return;
    this.fsm.pinned = State.isPinned;
    this.fsm.forceHome();
    this.expand(view);
  }

  /** A new Miku waits and Mochi has nothing else to say (he is blue). */
  private updateHintOn(): boolean {
    return !State.paused && showsUpdateHint(Updates.waiting(), State.effectiveState, State.pendingApproval != null);
  }

  /**
   * What a click or a hover opens on: while Mochi is blue, the new version
   * ("Miku X is out", Update now); otherwise the usual view. A waiting
   * permission or question always comes first.
   */
  private openingView(): IslandViewName {
    if (this.updateHintOn()) return "update";
    // A waiting request is a card from the notch: the island opens on the deck.
    return State.pendingApproval ? "overview" : State.defaultView();
  }

  reveal() {
    this.fsm.reveal();
  }

  /** Music started playing: the compact island, without the peek sound (musicReveal). */
  revealSilently() {
    this.silentReveal = true;
    this.fsm.reveal(this.wantsLyricsPill());
    this.silentReveal = false;
  }

  /** An alert stopped waiting for an answer: let the island auto-close again. */
  dropPin() {
    this.fsm.pinned = false;
    // The countdown the pin held back starts now, if the mouse is elsewhere.
    if (!this.wasInIsland) this.fsm.mouseLeft();
  }

  // ── Keyboard shortcuts (island/shortcuts.ts) ────────────────────────────────

  emote(name: BotEmoteName) {
    this.engine.triggerEmote(name);
    this.ensureRunning();
  }

  /** A new Miku is out: closed, the notice card says so (UpdateHost). */
  announce(): boolean {
    return this.notices?.update() ?? false;
  }

  /** Ctrl+P: keep the open island from folding away, or let it fold again. */
  setPinned(on: boolean) {
    State.isPinned = on;
    this.fsm.pinned = on;
    if (on) {
      // The countdown bar reads the state machine's deadline, cleared with it.
      this.fsm.cancelTimers();
    } else if (!this.wasInIsland && this.fsm.state === "home") {
      this.fsm.mouseLeft();
    }
    State.notify();
  }

  /** The island takes the keyboard, so its own shortcuts work (Mac: makeKey).
   *  It gives it back when it closes, or when the chat is left. */
  takeKeyboard() {
    void Bridge.focusWindow(true);
    // A view with a field already on screen takes it back too: the
    // view may not have changed since the last time it was opened.
    const view = this.views.get(State.view);
    if (view?.focus) window.setTimeout(() => view.focus?.(), 120);
  }

  /** The desktop shortcut needs a desktop Mochi: none on GNOME's Wayland. */
  canLeaveIsland(): boolean {
    return this.desktop.supported;
  }

  /** The desktop shortcut (macOS DesktopMochiController.flyOutOrHome). */
  flyOutOrHome() {
    // The greeting draws a Miku of its own: she stays for it, as for a drag (canDragOut).
    const busy = State.mode === "expanded" && State.view === "greeting";
    if (busy && !State.mochiOnDesktop) return;
    this.desktop.flyOutOrHome();
  }

  /** Ctrl+O / Ctrl+E go to the view on screen. */
  viewCommand(command: ViewCommand) {
    this.views.get(State.view)?.command?.(command);
  }

  // ── File drop ───────────────────────────────────────────────────────────────

  private onDragDrop(e: { type: string; paths?: string[]; count?: number }) {
    if (e.type !== "over") void Bridge.log(`drag ${e.type} ${e.paths?.length ?? 0} file(s)`);
    if (State.paused) return;
    switch (e.type) {
      case "enter":
      case "over": {
        if (State.fileDragOver) return;
        State.fileDragOver = true;
        // Files go on the shelf: the deck opens on it and Miku reaches up for them.
        Catch.hover(e.paths?.length || e.count || 1);
        this.showShelf();
        break;
      }
      case "leave": {
        if (!State.fileDragOver) return;
        State.fileDragOver = false;
        // The island deliberately stays open: the drag session is still alive.
        Catch.leave();
        State.notify();
        break;
      }
      case "drop": {
        State.fileDragOver = false;
        const paths = e.paths ?? [];
        void Bridge.log(`[drop-dbg ${Math.round(performance.now())}] island drop, ${paths.length} path(s)`);
        if (!paths.length) {
          Catch.leave();
          State.notify();
          return;
        }
        this.catchFiles(paths);
        break;
      }
    }
  }

  /** The deck, on its Shelf page — opened, or switched to if it is open. */
  private showShelf() {
    openDeckOn("shelf");
    if (State.mode === "expanded" && State.view === "overview") State.notify();
    else this.alert("overview");
    this.ensureRunning();
  }

  /**
   * Miku catches what was dropped and puts it on the shelf (views/catch.ts,
   * drawn by the deck). Nothing here waits on the file system: the copies into
   * the inbox run in the background while she catches.
   */
  private catchFiles(paths: string[]) {
    const drop = ++this.dropId;
    const names = paths.map((p) => p.split(/[\\/]/).pop() || "file");
    Catch.drop(names);
    this.showShelf();

    const t0 = performance.now();
    // How far each copy is, for Miku's copy bar and the ghost tiles.
    const progress = onEvent<{ path: string; copied: number; total: number }>("ingest-progress", (e) => {
      const i = paths.indexOf(e.path);
      if (drop === this.dropId && i >= 0 && e.total > 0) Catch.progress(i, e.copied / e.total);
    });
    const copies = paths.map((p, i) => Bridge.ingestFile(p).then(
      (file) => {
        void Bridge.log(`[drop-dbg ${Math.round(performance.now())}] copied after ${Math.round(performance.now() - t0)} ms`);
        if (drop !== this.dropId) return file;
        Catch.copied(i, file.name);
        void Shelf.refresh();
        return file;
      },
      (err) => {
        if (drop === this.dropId) Catch.failed(i);
        throw err;
      }));
    void Promise.allSettled(copies).then((results) => {
      void progress.then((off) => off());
      // Replaced by another drop while the copies ran.
      if (drop !== this.dropId) return;
      const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
      // Nothing made it to the shelf: say why instead of shelving nothing.
      if (failed && results.every((r) => r.status === "rejected")) {
        Catch.cancel();
        State.noteMessage = String(failed.reason).replace(/^Error:\s*/, "");
        this.setView("note");
        Sound.play("error");
        window.setTimeout(() => this.setView(State.defaultView()), 2400);
      }
    });
  }

  // ── Geometry ────────────────────────────────────────────────────────────────

  /** The closed island stays on screen (anything but "hidden"). */
  private get closedShows(): boolean {
    return closedIsland(State.settings.closedIsland) !== "hidden";
  }

  private targetSize(): { w: number; h: number; r: number } {
    if (State.mode === "hidden" && this.closedShows) {
      return { w: this.closedW, h: CLOSED_H, r: 10 };
    }
    const lyrics = this.lyricsActive();
    let { w, h } = islandSize(State.mode, State.view, lyrics, this.ribbonOpen);
    if (State.mode === "expanded" && State.view === "question" && State.pendingApproval?.questions) {
      h = QUESTION_PICKER_H;
    }
    const r = State.mode === "expanded" ? EXPANDED_CORNER : lyrics ? (this.ribbonOpen ? STAGE_CORNER : STRIP_CORNER) : ROUNDED_CORNER;
    return { w, h, r };
  }

  /** The pointer came onto or left the island: the ribbon follows after a beat. */
  private ribbonHover(inside: boolean) {
    if (this.ribbonTimer != null) window.clearTimeout(this.ribbonTimer);
    this.ribbonTimer = window.setTimeout(() => {
      this.ribbonTimer = null;
      this.ribbonPointer = inside;
      this.syncRibbon();
    }, inside ? RIBBON_IN_MS : RIBBON_OUT_MS);
  }

  /** Opens or closes the strip on its own curves; news on the island keeps it shut. */
  private syncRibbon() {
    const open = stripOpen(this.ribbonPointer, this.notices?.noticeOn === true);
    if (open === this.ribbonOpen) return;
    this.ribbonOpen = open;
    if (!this.lyricsActive()) return;
    const { w, h, r } = this.targetSize();
    this.sizeTarget = { w, h, r };
    const { ms, ease } = open ? RIBBON_OPEN : RIBBON_CLOSE;
    const now = performance.now();
    this.width.curveTowards(w, ms, now, ease);
    this.height.curveTowards(h, ms, now, ease);
    this.radius.curveTowards(r, ms, now, ease);
    this.ensureRunning();
  }

  private animateGeometry(shrinking: boolean) {
    const { w, h, r } = this.targetSize();
    // The destination is where the DOM lays out while the spring runs: the
    // body is built at its final size once and the shell resizes around it —
    // see applyGeometry. Miku's place is measured from the body's left edge,
    // so it moves with the body to stay where she is on screen.
    const shift = (w - this.sizeTarget.w) / 2;
    this.botCx.value += shift;
    this.botCx.target += shift;
    this.sizeTarget = { w, h, r };
    // Folding, she settles with the 340 ms curve instead of trailing out of
    // the shrinking shell; opening keeps the softer spring.
    for (const s of [this.botCx, this.botCy, this.botSize]) {
      if (shrinking) s.configure(0.3, 0.95);
      else s.configure(0.5, 0.72);
    }
    if (shrinking) {
      this.width.curveTowards(w);
      this.height.curveTowards(h);
      this.radius.curveTowards(r);
    } else {
      this.width.springTo(w);
      this.height.springTo(h);
      this.radius.springTo(r);
    }
    this.ensureRunning();
  }

  /** The geometry signature of the last frame's writes: once the springs have
   * settled, the writes below would only be re-parsed by the CSS engine. */
  private lastGeom = "";

  private applyGeometry() {
    const w = this.width.value;
    const hh = this.height.value;
    const r = this.radius.value;
    const t = this.sizeTarget;
    const geom = `${Math.round(w * 10)}|${Math.round(hh * 10)}|${Math.round(r * 10)}|${t.w}|${t.h}`;
    if (geom === this.lastGeom) return;
    this.lastGeom = geom;
    // The shell takes the animated size; the body inside keeps the final one
    // (fixed px, so only the shell lays out per frame) and stays centred. A
    // scale here stretched Miku, the text and the border out of shape.
    this.islandEl.style.width = `${w}px`;
    this.islandEl.style.height = `${hh}px`;
    this.islandEl.style.borderRadius = `0 0 ${r}px ${r}px`;
    const dx = (w - t.w) / 2;
    this.bodyEl.style.width = `${t.w}px`;
    this.bodyEl.style.height = `${t.h}px`;
    this.bodyEl.style.left = `${dx}px`;
    // While the shell is still smaller than the panel, the panel is cut to it.
    const side = Math.max(0, -dx);
    const bottom = Math.max(0, t.h - hh);
    this.clipEl.style.clipPath = side > 0.5 || bottom > 0.5
      ? `inset(0 ${side}px ${bottom}px round 0 0 ${r}px ${r}px)`
      : "";
    // These follow the island as it resizes, so they belong here rather than in
    // the state-driven DOM sync.
    this.clockEl.style.height = `${t.h}px`;
    // The song's ribbon is as tall as the shell at every frame of its way.
    const p = stripProgress(hh);
    this.lyricsPill.style.height = `${hh}px`;
    this.lyricsPill.style.borderRadius = `0 0 ${r}px ${r}px`;
    this.lyricsPill.style.setProperty("--p", p.toFixed(3));
    this.lyricsPill.classList.toggle("open", p > 0.6);
    this.greetingCanvas.style.left = `${(w - EXPANDED_W) / 2}px`;

    this.notices?.place(w, hh);
    this.pushIslandRect();
  }

  /** The window as the page sees it: the rect is measured in these. */
  private viewport(): { w: number; h: number } {
    return {
      w: window.innerWidth > 0 ? window.innerWidth : PANEL_W,
      h: window.innerHeight > 0 ? window.innerHeight : PANEL_H,
    };
  }

  /** The shape that may take the mouse, in window coordinates: what is drawn,
   *  not the whole window. The closed island, a notice card and the sign under
   *  the capsule need different room; a card and the sign reach right, and the
   *  empty mirror on their left must stay click-through. */
  private clickRect(): { x: number; y: number; w: number; h: number } {
    const w = this.width.value;
    const hh = this.height.value;
    const viewportW = this.viewport().w;
    let rx = (viewportW - w) / 2;
    let rw = w;
    let rh = hh;
    if (this.notices?.noticeOn) {
      rw = Math.max(rw, NOTICE_W);
      rx = (viewportW - rw) / 2;
      rh = Math.max(rh, this.notices.noticeH);
    } else if (this.notices?.flagOn) {
      // The flag sticks out to the right only: no mirrored band on the left.
      const half = viewportW / 2;
      const right = Math.max(rx + rw, half + w / 2 + this.notices.flagReach);
      rx = Math.min(rx, half - 8);
      rw = right - rx;
      rh = Math.max(rh, CLOSED_H);
    }
    return { x: rx, y: 0, w: rw, h: rh };
  }

  /** Tells Rust the clickable shape. `force` after the window was resized: the
   *  numbers may be the same as the last push's while the window is not, and
   *  Rust's folded hit test reads only what the page says it drew. */
  private pushIslandRect(force = false) {
    const rect = this.clickRect();
    const p = this.pushedRect;
    if (force || Math.abs(p.x - rect.x) > 0.5 || Math.abs(p.w - rect.w) > 0.5 || Math.abs(p.h - rect.h) > 0.5) {
      this.pushedRect = rect;
      const v = this.viewport();
      void Bridge.setIslandRect(rect.x, rect.y, rect.w, rect.h, v.w, v.h);
    }
  }

  /** Island rect in window coordinates (origin top-left of the 720×320 window). */
  private islandRect(): { x: number; y: number; w: number; h: number } {
    const w = this.width.value;
    const hh = this.height.value;
    const viewportW = window.innerWidth > 0 ? window.innerWidth : PANEL_W;
    return { x: (viewportW - w) / 2, y: 0, w, h: hh };
  }

  /** Whether the pointer is over this window right now, per the DOM's own
   *  hover state: the cursor poll is parked while the island is folded, so
   *  wasInIsland is stale at the moment an opened island must decide whether
   *  to arm its auto-close countdown. */
  private pointerOver(): boolean {
    return !!this.root.querySelector(":hover");
  }

  // ── Window collapse (hidden → tiny wake strip, zero polling) ────────────────

  private updateWindowCollapsed() {
    if (this.collapseTimer != null) {
      window.clearTimeout(this.collapseTimer);
      this.collapseTimer = null;
    }
    if (State.mode === "hidden") {
      this.stopLyricsTicker();
      // Let the island finish folding, then shrink the window to it — to the
      // closed island, or to the wake strip when that shows nothing: from
      // there nothing polls the cursor at all.
      this.collapseTimer = window.setTimeout(() => {
        this.collapseTimer = null;
        if (State.mode !== "hidden") return;
        this.collapsed = true;
        this.sendCollapsedSize(true);
      }, 420);
    } else if (this.collapsed) {
      // Grow the window back before the island animates open.
      this.collapsed = false;
      this.collapsedTo = { w: 0, h: 0 };
      void Bridge.setCollapsed(false);
    }
  }

  /**
   * Mochi in the closed island now and then blinks or glances around, as he
   * does on a Mac without a notch: a few frames every few seconds, the loop
   * asleep in between. Nothing runs for the other closed islands.
   */
  private scheduleClosedLife() {
    if (this.closedLife != null) window.clearTimeout(this.closedLife);
    this.closedLife = null;
    if (State.mode !== "hidden" || closedIsland(State.settings.closedIsland) !== "mochi") {
      this.closedLook = { x: 0, y: 0 };
      return;
    }
    this.closedLife = window.setTimeout(() => {
      this.closedLife = null;
      if (State.mode !== "hidden" || State.paused) return this.scheduleClosedLife();
      if (Math.random() < 0.55) {
        this.engine.blink();
      } else {
        this.closedLook = { x: (Math.random() * 2 - 1) * 0.8, y: (Math.random() * 2 - 1) * 0.3 };
      }
      this.closedAwakeUntil = performance.now() + 700;
      this.ensureRunning();
      this.scheduleClosedLife();
    }, 2500 + Math.random() * 3500);
  }

  /** Whether the words belong on screen, asked before the island is woken for
   *  them: a hidden island is not "compact", so the usual gate cannot be used. */
  wantsLyricsPill(): boolean {
    if (!this.lyricsInIsland() || !this.lyricsShown() || !this.sheet().length) return false;
    if (this.lyricsFeedHold) {
      return holdStillUp(this.lyricsFeedSince, Date.now());
    }
    // Words for a song that was never heard playing are not due: a tab met
    // paused (a video left on pause, a page that never started) has nothing to
    // say, and waking the island for it is the brief flash of another's lyrics.
    if (!this.lyricsPlayed) return false;
    const track = Spotify.state.track;
    if (track == null || !looksLikeSong(track, State.settings.lyricsVideos, true)) return false;
    return Spotify.state.playing || this.lyricsPausedAt == null;
  }

  /** The lines the pill follows: timed ones, or the plain ones the user chose. */
  private sheet() {
    const { timed, plain } = this.lyricsSong;
    return timed.length ? timed : plain.map((text) => ({ at: 0, text }));
  }

  private lyricsActive(): boolean {
    const s = Spotify.state;
    if (State.mode !== "compact" || !this.lyricsInIsland() || !this.lyricsShown()) return false;
    if (!this.sheet().length) return false;
    // Something other than the song owns the session: the words stay up, frozen
    // on the line they reached. That is a grace period for a glance at another
    // tab, not a freeze: past HOLD_MAX_MS the user is watching something else,
    // and the pill goes with the song — and so does the song's turn at its
    // words, or a tab handed back afterwards would start the grace over.
    if (this.lyricsFeedHold) {
      if (holdStillUp(this.lyricsFeedSince, Date.now())) {
        this.lyricsPausedAt = null;
        return true;
      }
      this.lyricsPlayed = false;
      return false;
    }
    if (s.track == null || !looksLikeSong(s.track, State.settings.lyricsVideos, true)) return false;
    // A pause keeps the pill for its grace period, exactly like the floating
    // card: a skip back is not the end of the song. That grace belongs to a song
    // that was playing, though: a track met already paused (a tab reopened on
    // yesterday's video, a page that never started) is not a pause, it is
    // silence, and silence has no words.
    if (s.playing) {
      this.lyricsPausedAt = null;
      this.lyricsPlayed = true;
      return true;
    }
    const grace = pauseGrace(this.lyricsPlayed, this.lyricsPausedAt, Date.now());
    this.lyricsPausedAt = grace.pausedAt;
    this.lyricsPlayed = grace.played;
    return grace.show;
  }

  private lyricsShown(): boolean {
    return State.settings.lyrics?.shown === true;
  }

  /** Lyrics draw in the top pill unless a setting says "floating". A file from
   *  before `lyrics.placement` existed carries no value there, and no value
   *  means the island, which is the default. */
  private lyricsInIsland(): boolean {
    return State.settings.lyrics?.placement !== "floating"
      && State.settings.lyricsPlacement !== "floating";
  }

  /** Change lyrics is trying words on, keeping them or giving them up. */
  private onLyricsChoice(choice: LyricsChoice) {
    applyChoice(choice);
    const played = this.lyricsPlayed;
    this.lyricsKey = "";
    this.lyricsShownKey = "";
    this.trackKey = "";
    this.lyricsRetryKey = "";
    void this.syncLyricsPill(Spotify.state);
    // A paused song keeps wearing its words while another pair is tried on.
    this.lyricsPlayed ||= played;
    this.ensureRunning();
  }

  /** Fetches the words once per track and keeps the pill's three lines current. */
  private async syncLyricsPill(s: SpotifyState) {
    // State can notify before build() has made the pill (the constructor
    // subscribes first). There is nothing to draw in yet; setMode and the next
    // report come back to it.
    if (!this.lyricsPill) return;
    const track = s.track;
    if (!track || !this.lyricsInIsland() || !this.lyricsShown()) {
      this.hideLyricsPill();
      return;
    }
    // Something that is not a song has taken the session: an Instagram feed, a
    // YouTube video, a Short, an hour-long stream. A browser publishes one media
    // session for all of its tabs, so these reports alternate with the song's
    // while it plays on, and hiding at once made the words need a manual
    // pause/play to come back.
    //
    // A hold is granted to a glance, and only to a glance: the song must have
    // been heard playing, and what took the session must not be playing itself.
    // A video that is playing is what the ears are on — the song is not the
    // sound any more, and its words must never stand over the next video — so
    // the song loses its turn here: the next report for it is not a pause of
    // something that was just playing, it is a tab that was left paused, and a
    // paused tab has no words (see lyricsActive).
    if (!hasChoice(track) && !looksLikeSong(track, State.settings.lyricsVideos, !knownMissing(track))) {
      const next = takeoverState(this.lyricsPlayed, s.playing, this.lyricsFeedSince, Date.now());
      this.lyricsFeedHold = next.hold;
      this.lyricsFeedSince = next.since;
      this.lyricsPlayed = next.played;
      this.refreshLyricsPill();
      return;
    }
    this.lyricsFeedHold = false;
    this.lyricsFeedSince = null;
    // The source is part of the key: turning NetEase on asks the song again.
    const key = `${track.artist}\u0000${track.title}\u0000${Math.round(track.duration)}\u0000${State.settings.lyricsNetease === true}`;
    if (key === this.lyricsKey) {
      if (s.playing) this.lyricsPlayed = true;
      // Refreshed rather than drawn: a takeover may have hidden the pill a
      // moment ago, and drawing into a hidden pill would leave the song silent
      // on screen until something else woke the island.
      this.refreshLyricsPill();
      return;
    }
    // A busy LRCLIB cleared this song's key a moment ago: do not ask again on
    // every tick, only once the cooldown is over.
    if (key === this.lyricsRetryKey && Date.now() < this.lyricsRetryAt) return;
    this.lyricsKey = key;
    this.lyricsTitle = track.title;
    this.lyricsArtist = track.artist;
    // A new song: the last one's cover must not stay up while this one's loads.
    const mine = ++this.lyricsGeneration;
    const cached = cachedSong(track);
    if (!cached && this.lyricsLoading) {
      // Another track's words are on the way, and its answer will be dropped by
      // the generation check below. Asking for this one waits for that answer,
      // so the key is cleared and the next report asks again: a second of
      // skipping through an album must not leave the pill blank for good.
      this.lyricsKey = "";
      // What is on the stage belongs to the track before this one, and this
      // track's title has just been worn over it: that is one song's words under
      // another's name. The old words go, and the next answer brings its own.
      this.lyricsSong = { timed: [], plain: [] };
      this.lyricsRomanized.clear();
      this.lyricsTitle = "";
      this.lyricsArtist = "";
      this.lyricsPlayed = false;
      this.refreshLyricsPill();
      return;
    }
    this.lyricsSong = { timed: [], plain: [] };
    this.lyricsRomanized.clear();
    this.lyricsPausedAt = null;
    // Whether this song was heard playing decides whether a pause in it is a
    // pause (words keep a moment) or silence (no words at all).
    this.lyricsPlayed = s.playing;
    this.lyricsLastAt = Math.max(0, spotifyPosition(s, Date.now()));
    this.refreshLyricsPill();
    if (!cached) this.lyricsLoading = true;
    let words = cached;
    try {
      words = cached ?? await fetchSong(track);
    } catch {
      // LRCLIB unreachable: no words this time, and the next report tries again.
      this.lyricsLoading = false;
      if (mine === this.lyricsGeneration) this.lyricsKey = "";
      return;
    }
    this.lyricsLoading = false;
    if (mine !== this.lyricsGeneration) return;
    this.lyricsSong = words ?? { timed: [], plain: [] };
    this.lyricsRomanized.clear();
    // The strip follows timed words only, except plain ones the user chose.
    if (!hasChoice(track)) this.lyricsSong = { timed: this.lyricsSong.timed, plain: [] };
    if (!this.lyricsSong.timed.length && !this.lyricsSong.plain.length) {
      // No words. A song LRCLIB has none for is settled (the page remembers the
      // miss); a busy answer is not, and clears the key so a later report asks
      // again — otherwise one 503 during a song would leave the pill blank
      // until the next track.
      if (!knownMissing(track)) {
        this.lyricsRetryKey = key;
        this.lyricsRetryAt = Date.now() + LYRICS_RETRY_MS;
        this.lyricsKey = "";
      }
      return;
    }
    this.lyricsRetryKey = "";
    this.lyricsRetryAt = 0;
    // A Japanese song's kanji need the dictionary; until it lands the lines
    // show as written, then the pill redraws itself.
    const lines = this.sheet().map((l) => l.text);
    if (languageOfLines(lines) === "japanese" && !japaneseReady()) {
      const ready = await ensureJapaneseTokenizer();
      if (mine !== this.lyricsGeneration) return;
      if (ready) {
        this.lyricsLanguage = "japanese";
        // Lines drawn while the dictionary loaded were read without it (kanji
        // left as written): read them again now that it is here.
        this.lyricsRomanized.clear();
        this.lyricsShownKey = "";
      }
    }
    const spoken = languageOfLines(lines);
    if (spoken !== this.lyricsLanguage) {
      this.lyricsLanguage = spoken;
      this.lyricsRomanized.clear();
    }
    this.drawLyricsPill(Spotify.state);
    this.refreshLyricsPill();
    // Words just landed (a new song, or "Lock to top" from the floating card,
    // which sends no player report): a folded island wakes for them, as it does
    // when a song starts (applySpotify).
    if (State.mode === "hidden" && !State.paused && this.wantsLyricsPill()) this.revealSilently();
  }

  private lyricsLanguage: "japanese" | "chinese" | null = null;
  /** The title the words belong to, kept across a feed app's takeover. */
  private lyricsTitle = "";
  private lyricsArtist = "";
  private lyricsPausedAt: number | null = null;
  private lyricsEls: {
    song: HTMLElement; miku: HTMLCanvasElement; current: HTMLElement; next: HTMLElement;
    /** The sung line's words, inline so the wipe runs along a wrapped line's rows in turn. */
    ink: HTMLElement;
    bar: HTMLElement; play: HTMLElement;
    /** The ribbon at rest: every sung line on one running track. */
    win: HTMLElement; track: HTMLElement;
  } | null = null;
  /** The track's lines, with their place in the song; rebuilt when the words change. */
  private trackLines: { at: number; ink: HTMLElement }[] = [];
  private trackKey = "";
  private trackSeen: number | null = null;
  /** Her sway: how much of it is in (0 paused … 1 singing) and her own clock. */
  private groove = 0;
  private sway = 0;
  private swayAt: number | null = null;

  /**
   * The song's strip: a small Miku singing, the song's name with its buttons,
   * the sung line and the next one, and the song's clock as a hairline. Kept
   * short on purpose: it stays on screen for the whole song.
   */
  private buildLyricsPill() {
    if (this.lyricsEls) return this.lyricsEls;
    const miku = h("canvas", { class: "ms-miku" }) as HTMLCanvasElement;
    const song = h("div", { class: "ms-song" });
    const ink = h("span", { class: "ms-ink" });
    const current = h("div", { class: "ms-line current" }, ink);
    const next = h("div", { class: "ms-line next" });
    const bar = h("i");
    // Buttons act on the player; none of their presses may open the island's card.
    const button = (cls: string, label: string, onClick: () => void, ...kids: (Node | string)[]) => {
      const b = h("button", { class: cls, title: label, "aria-label": label }, ...kids);
      b.addEventListener("mousedown", (e) => e.stopPropagation());
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        onClick();
      });
      return b;
    };
    const play = button("ms-play", t("Play"), () => {
      const st = Spotify.state;
      if (!st.running) return;
      Spotify.state = { ...st, playing: !st.playing, position: spotifyPosition(st, Date.now()), positionAt: Date.now() };
      State.notify();
      void Bridge.spotifyControl("playPause");
    });
    const ctl = h("div", { class: "ms-ctl" },
      button("ms-find", t("Change lyrics"), () => void Bridge.finderOpen(), svg(ICONS.magnifier, 11)),
      button("ms-skip", t("Previous"), () => void Bridge.spotifyControl("previous"), svg(ICONS.backward, 11)),
      play,
      button("ms-skip", t("Next"), () => void Bridge.spotifyControl("next"), svg(ICONS.forward, 11)),
      // The way out to the floating card, where a right-click alone was before.
      button("ms-detach", t("Detach from top"), () => void Bridge.lyricsSetPlacement("floating"), "⇱"),
    );
    const track = h("div", { class: "ms-track" });
    // The strip holds the same words: the running line is decoration to a reader.
    const win = h("div", { class: "ms-win", "aria-hidden": "true" }, track);
    this.lyricsPill.replaceChildren(
      win,
      h("div", { class: "ms-strip" },
        h("div", { class: "ms-main" }, h("div", { class: "ms-head" }, song, ctl), h("div", { class: "ms-words" }, current, next)),
        h("div", { class: "ms-bar" }, bar)),
      miku);
    this.trackKey = "";
    this.lyricsEls = { song, miku, current, next, ink, bar, play, win, track };
    return this.lyricsEls;
  }

  /** The parts that move every tick: Miku, the clock and the play button. */
  private paintStage(s: SpotifyState) {
    const els = this.lyricsEls;
    if (!els) return;
    const d = s.track?.duration ?? 0;
    const pos = Math.min(d, spotifyPosition(s, Date.now()));
    const barW = d > 0 ? `${(pos / d) * 100}%` : "0%";
    if (els.bar.style.width !== barW) els.bar.style.width = barW;
    const icon = s.playing ? "pause" : "play";
    if (els.play.dataset.icon !== icon) {
      els.play.dataset.icon = icon;
      els.play.replaceChildren(svg(s.playing ? ICONS.pause : ICONS.play, 11));
      els.play.title = s.playing ? t("Pause") : t("Play");
      els.play.setAttribute("aria-label", els.play.title);
    }
  }

  /** Miku on the stage, one frame per screen refresh while the stage is up. */
  private stageRaf: number | null = null;
  private stageLoop = () => {
    this.stageRaf = null;
    if (this.lyricsPill.hidden || !this.lyricsEls) return;
    this.paintStageMiku(Spotify.state);
    this.paintTrack(Spotify.state);
    this.stageRaf = requestAnimationFrame(this.stageLoop);
  };

  private paintStageMiku(s: SpotifyState) {
    const els = this.lyricsEls;
    if (!els) return;
    const c = els.miku;
    const x = ctx2d(c);
    const w = c.clientWidth;
    const hh = c.clientHeight;
    if (!x || !w || !hh) return;
    const dpr = window.devicePixelRatio || 1;
    if (c.width !== Math.round(w * dpr)) c.width = Math.round(w * dpr);
    if (c.height !== Math.round(hh * dpr)) c.height = Math.round(hh * dpr);
    x.setTransform(1, 0, 0, 1, 0, 0);
    x.clearRect(0, 0, c.width, c.height);
    // Her own time, in real seconds: a skip in the song may not hurry her.
    const still = mikuStill();
    const now = performance.now() / 1000;
    const dt = Math.min(0.1, now - (this.swayAt ?? now));
    this.swayAt = now;
    this.sway += dt;
    this.groove = still ? 0 : this.groove + ((s.playing ? 1 : 0) - this.groove) * (1 - Math.exp(-dt / 0.4));
    const p = stripProgress(this.height.value);
    const place = mikuPlace(p);
    x.setTransform(place.k * dpr, 0, 0, place.k * dpr, place.x * dpr, place.y * dpr);
    const { joints, dip } = mikuSway(this.sway, this.groove, p);
    x.translate(0, dip);
    const variant = resolveVariantNow(parseVariant(State.settings.mikuVariant));
    const pose = this.groove > 0.5 ? "singing" : "idle";
    const rest = chibiArms("idle");
    const sing = chibiArms("singing");
    const arms = rest.map((a, i) => a + (sing[i] - a) * this.groove) as [number, number, number, number];
    drawChibi(x, pose, still ? 0 : this.sway, variant, { noShadow: true, ...(still ? {} : { joints, arms }) });
  }

  /** The ribbon's running line: the words already sung are filled, and the
   *  point being sung is kept a third of the way in. */
  private paintTrack(s: SpotifyState) {
    const els = this.lyricsEls;
    const still = !this.lyricsSong.timed.length;
    const lines = this.sheet();
    if (!els || !lines.length || this.height.value >= STAGE_H) return;
    const romanize = State.settings.lyricsRomanize !== false;
    const key = `${this.lyricsKey}|${this.lyricsLanguage}|${romanize}|${(State.settings.lyricsRomajiLangs ?? []).join(",")}`;
    if (key !== this.trackKey) {
      this.trackKey = key;
      this.trackSeen = null;
      this.trackLines = [];
      const parts: HTMLElement[] = [];
      for (let at = 0; at < lines.length; at++) {
        const text = lines[at].text && romanize ? romanizeMixed(lines[at].text, this.lyricsLanguage, State.settings.lyricsRomajiLangs) : lines[at].text;
        if (!text.trim()) continue;
        const ink = h("span", { class: "ms-ink", text });
        this.trackLines.push({ at, ink });
        parts.push(ink, h("i", { text: "♪" }));
      }
      els.track.replaceChildren(...parts);
    }
    const pos = this.lyricsFeedHold ? this.lyricsLastAt : Math.max(0, spotifyPosition(s, Date.now()));
    const index = still ? 0 : Math.max(0, lineIndexAt(lines, pos));
    let current = 0;
    while (current + 1 < this.trackLines.length && this.trackLines[current + 1].at <= index) current++;
    const line = this.trackLines[current];
    if (!line) return;
    // Past a line that has no words of its own (an interlude), the last one is done.
    const done = still ? 0 : line.at < index ? 1 : sungFraction(lines, index, pos, s.track?.duration ?? 0);
    this.trackLines.forEach((l, n) => l.ink.style.setProperty("--sung", n < current ? "100%" : n > current ? "0%" : `${(done * 100).toFixed(1)}%`));
    const width = els.win.clientWidth;
    const edge = done * line.ink.offsetWidth;
    let x: number;
    if (mikuStill()) {
      // Pages that stand still, each starting with the last words of the one before.
      const page = Math.max(60, width - 110);
      x = 26 - line.ink.offsetLeft - Math.floor(Math.max(0, edge - 1) / page) * page;
    } else {
      const to = line.ink.offsetLeft + edge;
      this.trackSeen = this.trackSeen === null || Math.abs(to - this.trackSeen) > 420 ? to : this.trackSeen + (to - this.trackSeen) * 0.14;
      x = 120 - this.trackSeen;
    }
    els.track.style.transform = `translateX(${x}px)`;
  }

  private drawLyricsPill(s: SpotifyState) {
    // Plain words have no times: they stay on the first line.
    const still = !this.lyricsSong.timed.length;
    const lines = this.sheet();
    if (!lines.length) return;
    this.buildLyricsPill();
    this.paintStage(s);
    // A hold shows the song's own clock, stopped where it stopped: the track
    // that owns the session has a timeline of its own, and reading it would
    // scroll these words to a place they never reached.
    const at = this.lyricsFeedHold ? this.lyricsLastAt : Math.max(0, spotifyPosition(s, Date.now()));
    if (!this.lyricsFeedHold) this.lyricsLastAt = at;
    const index = still ? 0 : Math.max(0, lineIndexAt(lines, at));
    // Music alone — a long intro, an interlude — is not words to sing.
    const interlude = !still && instrumentalAt(lines, index, at, s.track?.duration ?? 0);
    // The karaoke wipe and the user's text colour, as on the floating card.
    const ink = State.settings.lyricsTextColor;
    if (/^#[0-9a-fA-F]{6}$/.test(ink ?? "")) this.lyricsPill.style.setProperty("--lyrics-ink", ink);
    const wipe = still ? "0%" : `${(sungFraction(lines, index, at, s.track?.duration ?? 0) * 100).toFixed(1)}%`;
    // The stage wears the song's own title, never the name of whatever took the
    // session over: a feed app's title belongs to the feed, not to these words.
    // An empty name stays empty rather than borrowing the live track's: a page
    // that reported no artist would otherwise wear the video's channel over
    // another song's words, which reads as if the words were the video's own.
    const title = this.lyricsTitle;
    const artist = this.lyricsArtist;
    // The same line (most of the song): nothing to redraw, nothing to romanize.
    const romanizeOn = State.settings.lyricsRomanize !== false;
    const key = `${this.lyricsKey}|${this.lyricsLanguage}|${index}|${interlude ? "♪" : ""}|${title}|${artist}|${romanizeOn}|${(State.settings.lyricsRomajiLangs ?? []).join(",")}`;
    if (key === this.lyricsShownKey && this.lyricsEls) {
      // The wipe runs only while a voice does; an interlude's note does not sing.
      if (!interlude) this.lyricsEls.ink.style.setProperty("--sung", wipe);
      return;
    }
    this.lyricsShownKey = key;

    const els = this.buildLyricsPill();
    // The next line skips the instrumental gaps LRCLIB stamps.
    const after = nextSungLine(lines, index);
    const read = (i: number) => {
      if (i < 0 || i >= lines.length) return "";
      if (!romanizeOn) return lines[i].text;
      let text = this.lyricsRomanized.get(i);
      if (text === undefined) {
        text = romanizeMixed(lines[i].text, this.lyricsLanguage, State.settings.lyricsRomajiLangs);
        this.lyricsRomanized.set(i, text);
      }
      return text;
    };
    els.song.textContent = [title, artist].filter(Boolean).join(" · ");
    // An interlude is music alone: a note in place of words no one is singing,
    // and none of the wipe across it.
    els.ink.textContent = interlude ? "♪ …" : read(index);
    els.ink.style.setProperty("--sung", interlude ? "0%" : wipe);
    // A short line is sung large; one that would wrap at that size takes two smaller rows.
    // Measured on a canvas: the pill may still be hidden or mid-resize here.
    const pen = ctx2d(els.miku);
    if (pen) {
      pen.font = `700 18px ${getComputedStyle(this.lyricsPill).fontFamily}`;
      els.current.classList.toggle("long", pen.measureText(els.ink.textContent).width > STAGE_LINE_W);
    }
    els.next.textContent = read(after);
  }

  /** Shows the pill only while it belongs on screen: the island is compact. */
  private refreshLyricsPill() {
    const active = this.lyricsActive();
    const was = !this.lyricsPill.hidden;
    this.lyricsPill.hidden = !active;
    // While the words are up, the compact island does not fold on its own: the
    // pill lives inside it, and retracting the island would take it away
    // mid-song. The pointer leaving is not a stop.
    this.fsm.setHeldOpen(active);
    if (active) {
      if (!was) {
        this.ribbonPointer = this.wasInIsland;
        this.ribbonOpen = stripOpen(this.wasInIsland, this.notices?.noticeOn === true);
      }
      this.drawLyricsPill(Spotify.state);
      this.startLyricsTicker();
    } else {
      this.stopLyricsTicker();
    }
    if (was !== active) this.animateGeometry(!active);
  }

  private hideLyricsPill() {
    this.lyricsKey = "";
    this.lyricsRetryKey = "";
    this.lyricsRetryAt = 0;
    this.lyricsGeneration++;
    this.lyricsSong = { timed: [], plain: [] };
    this.lyricsRomanized.clear();
    this.lyricsShownKey = "";
    this.lyricsFeedHold = false;
    this.lyricsFeedSince = null;
    this.lyricsTitle = "";
    this.lyricsArtist = "";
    this.lyricsPausedAt = null;
    this.lyricsPlayed = false;
    this.lyricsLastAt = 0;
    this.lyricsPill.replaceChildren();
    this.lyricsEls = null;
    this.stopLyricsTicker();
    const was = !this.lyricsPill.hidden;
    this.lyricsPill.hidden = true;
    // No words any more: the island may fold on its own timer again, starting
    // from now rather than from whenever the pointer last left it.
    this.fsm.setHeldOpen(false);
    if (was) this.animateGeometry(true);
  }

  private startLyricsTicker() {
    if (this.stageRaf == null) this.stageRaf = requestAnimationFrame(this.stageLoop);
    if (this.lyricsTicker != null) return;
    this.lyricsTicker = window.setInterval(() => {
      if (!this.lyricsActive()) {
        // The pause grace ran out, the song ended, or the player stopped:
        // refreshLyricsPill hides the pill and releases the island's hold.
        this.refreshLyricsPill();
        return;
      }
      this.drawLyricsPill(Spotify.state);
    }, LYRICS_TICK_MS);
  }

  private stopLyricsTicker() {
    if (this.stageRaf != null) cancelAnimationFrame(this.stageRaf);
    this.stageRaf = null;
    if (this.lyricsTicker == null) return;
    window.clearInterval(this.lyricsTicker);
    this.lyricsTicker = null;
  }

  /** A toast Windows showed (pc_notifications.rs): LINE / Discord, or any other app. */
  pcNotification(n: { app: string; name?: string; title: string; body: string; target?: string | null }) {
    void this.notices.pcNotification(n);
  }

  /** Discord or LINE itself came to the front: its messages were read there. */
  pcRead(app: string) {
    this.notices.pcRead(app);
  }

  /** Miku was just updated: What's new comes down from the notch as a notice card. */
  whatsNew(release: WhatsNewRelease, allChanges: () => void): boolean {
    return this.notices.whatsNew(release, allChanges);
  }

  /** A brand-new install: the hello card, once (whats-new/controller.ts). */
  welcome(): boolean {
    return this.notices.welcome(() => void Bridge.openSettingsOn("home"));
  }

  /** The morning's one card, after the greeting (island/briefing.ts). */
  briefing(): boolean {
    return this.notices.briefing();
  }

  /** Mail landed while you were at the PC (gmail.rs's watch). */
  gmailNew(n: { count: number; mail: { from: string; subject: string } | null }) {
    this.notices.gmail(n);
  }

  /** An agent's app came to the front: the "finished" notice is seen. */
  agentSeen() {
    this.notices.agentSeen();
  }

  /** A new WhatsApp message: its card grows out of the capsule. */
  notify() {
    this.notices.whatsapp();
  }

  /** The pointer is on the folded window (Rust's `closed-hover`): the island wakes. */
  wakeFromClosed() {
    // The heartbeat repeats while the pointer rests there and stops when it
    // leaves — the notice card holds and folds by it.
    this.notices.pointer(true);
    if (State.mode !== "hidden") return;
    Sound.resume();
    this.fsm.mouseEntered();
  }

  /** Tells Rust the folded window's size: the closed island's, or none (the strip). */
  private sendCollapsedSize(force = false) {
    let size = this.closedShows ? { w: this.closedW, h: CLOSED_H } : { w: 0, h: 0 };
    // The news ribbon, or the flag beside the island, need their room too.
    if (this.notices?.noticeOn) size = { w: Math.max(size.w, NOTICE_W + 20), h: Math.max(size.h, this.notices.noticeH + 12) };
    else if (this.notices?.flagOn) size = { w: size.w + 2 * this.notices.flagReach, h: Math.max(size.h, CLOSED_H) };
    if (!force && size.w === this.collapsedTo.w && size.h === this.collapsedTo.h) return;
    this.collapsedTo = size;
    if (size.w > 0) void Bridge.setCollapsed(true, size.w, size.h);
    else void Bridge.setCollapsed(true);
  }

  /**
   * What the closed island shows, redrawn when it changes (the minute, the
   * song, the plan): a new width animates the island and, once folded,
   * resizes the window to it.
   */
  /** The closed strip's text at its true fractional width. scrollWidth rounds
   *  down to an integer, and a fraction of a pixel short is all it takes for
   *  text-overflow to hang an ellipsis on a text that would have fit. */
  private closedTextWidth(): number {
    const range = document.createRange();
    range.selectNodeContents(this.closedText);
    return range.getBoundingClientRect().width;
  }

  private updateClosed() {
    const style = closedIsland(State.settings.closedIsland);
    // Without a strip to click, hovering the top edge peeks at the compact island.
    this.fsm.peeks = !this.closedShows;
    const track = Spotify.state.track;
    // Today's next event, for the "soonest" style and the quarter-hour takeover.
    const ev = Soon.nextTimedEvent(new Date());
    const content: ClosedContent | null = State.mode === "hidden" || this.collapsed
      ? closedContent(style, {
        now: new Date(),
        locale: language(),
        planUsage: State.planUsage,
        music: State.spotifyPlaying && track ? { title: track.title, artist: track.artist } : null,
        weather: State.weatherBrief,
        soonest: ev ? { text: Soon.capsuleText(ev), minutes: ev.minutes } : null,
      })
      : null;
    // The synth strip is the mochi look itself: Miku's head sits in the left end
    // whenever the island is folded in that style, whatever the line says (a
    // song, the time, or the next event), so the line always keeps her room.
    const strip = style === "mochi" && content != null;
    // The equaliser moves only while a song plays; without one it lies still.
    const live = strip && content?.eq === true && State.spotifyPlaying;
    this.closedEl.classList.toggle("live", live);
    // Files on the shelf ride along, small, after the text.
    const shelved = content ? Shelf.files.length : 0;
    const key = content ? `${style}|${content.text}|${content.dot ?? ""}|${content.note}|${content.eq ?? false}|${live}|${shelved}` : style;
    const shown = State.mode === "hidden" && this.closedShows;
    this.closedEl.classList.toggle("on", shown && content != null);
    if (key === this.closedKey) return;
    this.closedKey = key;
    this.closedText.textContent = content?.text ?? "";
    this.closedEl.classList.toggle("note", content?.note === true);
    this.closedEl.classList.toggle("synth", strip);
    this.closedDot.style.display = content?.dot ? "" : "none";
    this.closedShelf.textContent = shelved > 0 ? `📎 ${shelved}` : "";
    this.closedShelf.style.display = shelved > 0 ? "" : "none";
    if (content?.dot) this.closedDot.style.background = content.dot;
    // Measured as drawn: the font and the language decide the width.
    // Miku's head always on the synth strip; the equaliser only while it shows (a song).
    const extras = (content?.dot ? 12 : 0) + (content?.note ? 16 : 0)
      + (strip ? (content?.eq === true && live ? SYNTH_EXTRA : SYNTH_HEAD) : 0)
      // The count, and the flex gap before it (7 px on the synth strip) plus a pixel of rounding.
      + (shelved > 0 ? 8 + this.closedShelf.getBoundingClientRect().width : 0);
    const w = closedWidth(content ? this.closedTextWidth() : 0, extras);
    if (w !== this.closedW) {
      this.closedW = w;
      if (State.mode === "hidden") {
        this.animateGeometry(w < this.width.value);
        if (this.collapsed) this.sendCollapsedSize();
      }
    }
  }

  // ── Input ───────────────────────────────────────────────────────────────────

  private wireInput() {
    // Folded, the window is only the closed island (or the wake strip): the
    // pointer coming onto it is all there is to hear, and it wakes the island.
    const wake = () => {
      Sound.resume();
      if (State.mode === "hidden") this.fsm.mouseEntered();
    };
    this.wakeStrip.addEventListener("mouseenter", wake);
    this.root.addEventListener("mouseover", () => {
      if (this.collapsed) wake();
    });
    // The open island never auto-closes while the pointer rests on it: the
    // countdown is armed only on leaving (mouseLeft) and cleared on entering —
    // both by the cursor poll and here, by the webview's own hover events,
    // so a resting pointer inside always holds it.
    this.root.addEventListener("mouseenter", () => {
      if (State.mode === "expanded") this.fsm.mouseEntered();
    });
    this.root.addEventListener("mouseleave", () => {
      if (State.mode === "expanded") this.fsm.mouseLeft();
    });

    this.islandEl.addEventListener("mousedown", (e) => {
      Sound.resume();
      State.lastActivity = performance.now();
      // A click makes a hover-opened island an ordinary open one.
      this.fsm.userInteracted();
      // A press on Mochi may become a drag out to the desktop.
      if (e.button === 0 && this.isBotHit(e.clientX, e.clientY)) {
        this.botPress = { x: e.clientX, y: e.clientY };
      }
      if (State.mode !== "expanded") {
        this.fsm.click();
        return;
      }
      if (this.isBotHit(e.clientX, e.clientY)) {
        this.cancelBotHover();
        this.engine.slap();
      }
    });

    // No browser menu in the island: Back and Refresh have no page to go to,
    // Save as and Print would file a widget away. Only text fields keep it —
    // copy and paste live there — and the WhatsApp rows grow their own menu.
    // Document-wide, because the window is bigger than the island while a
    // notice card or the hanging sign is up: a right-click on the empty part
    // of it must not reach WebView2's own menu either.
    document.addEventListener("contextmenu", (e) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, [contenteditable]")) return;
      e.preventDefault();
    });

    // The window is resized to hold whatever is up (the closed island, a notice
    // card, the sign): the clickable shape follows it. The push made before the
    // resize still carries the old viewport's width, so the new one lands here.
    window.addEventListener("resize", () => this.pushIslandRect(true));

    // Dragging Mochi out of the island puts him on the desktop.
    window.addEventListener("mousemove", (e) => {
      if (this.desktop.carrying) {
        this.desktop.carry(e.clientX, e.clientY);
        return;
      }
      const press = this.botPress;
      if (!press) return;
      if (!(e.buttons & 1)) {
        this.botPress = null;
        return;
      }
      if (Math.hypot(e.clientX - press.x, e.clientY - press.y) <= DRAG_THRESHOLD) return;
      this.botPress = null;
      if (!this.canDragOut()) return;
      this.cancelBotHover();
      this.desktop.pickUp(e.clientX, e.clientY);
    });
    window.addEventListener("mouseup", (e) => {
      this.botPress = null;
      if (this.desktop.carrying) this.desktop.carryEnd(e.clientX, e.clientY);
    });

    // Only keys typed into the island itself land here, never Escape typed in
    // a terminal — so it may fold a waiting card away, as Escape in the notch
    // does on macOS.
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && State.mode === "expanded") {
        if (State.pendingApproval) this.foldApproval();
        else if (!State.isPinned) this.collapse();
      }
      State.lastActivity = performance.now();
    });

    void onDragDrop((e) => this.onDragDrop(e));
    // What waits on the shelf, for the closed island's count.
    void Shelf.refresh();

    // Outside Tauri (plain browser) drive the cursor from DOM events so the
    // island can be inspected with `npm run dev`.
    if (!IS_TAURI) this.followPageCursor();
  }

  /**
   * Takes the cursor from the page's own mouse events instead of Rust's poll.
   * Used where the OS has no global cursor position (Wayland): the events only
   * fire while the pointer is over the island, so leaving the window is
   * reported as a cursor far away, which is what the poll would have said.
   */
  followPageCursor() {
    window.addEventListener("mousemove", (e) => this.onCursor(e.clientX, e.clientY));
    window.addEventListener("mouseout", (e) => {
      if (e.relatedTarget == null) this.onCursor(-10_000, -10_000);
    });
  }

  /**
   * Pointer on/off the island as the compositor sees it (Linux only). Null
   * until the first report, so a platform that never sends it is not gated.
   */
  private pointerInside: boolean | null = null;

  setPointerInside(inside: boolean) {
    this.pointerInside = inside;
  }

  /** How loud the voice on the mic is right now (pill-bands): her mouth opens
   * with it while she dictates or answers. The loop stays up on `busy`. */
  setVoice(level: number) {
    this.engine.setVoiceLevel(level);
    this.ensureRunning();
  }

  /** The system's music (music-bands): the dance rides its energy and beat. */
  setMusic(bands: number[]) {
    const { rms, bass } = bandStats(bands);
    this.engine.setMusicEnergy(rms, bass);
    this.ensureRunning();
  }

  /** A small ritual worth saying — a break, a milestone. Its card waits for a
   *  quiet moment (notices.sync): never over an approval or the open island. */
  ritual(r: Ritual) {
    State.ritual = r;
    this.notices.sync();
  }

  /** An agent's turn ended, well or not: its card comes down from the notch. */
  agentDone(id: string, ok: boolean) {
    this.notices.agentDone(id, ok);
  }

  /** Cursor in window-logical coordinates. */
  onCursor(x: number, y: number) {
    // WebKitGTK can deliver a mousemove after the pointer has left the layer
    // surface; trusting it re-enters the island and the auto-close never runs.
    if (this.pointerInside === false) {
      x = -10_000;
      y = -10_000;
    }
    State.mouse = { x, y };
    const rect = this.islandRect();
    State.mouseInIsland = { x: x - rect.x, y: y - rect.y };

    const inIsland =
      x >= rect.x - HIT_MARGIN && x <= rect.x + rect.w + HIT_MARGIN &&
      y >= rect.y - HIT_MARGIN && y <= rect.y + rect.h + HIT_MARGIN;

    // Recorded before the state machine hears of it: a transition it makes
    // right away (open on hover) reads where the pointer is, and must not see
    // the pointer as still outside.
    const wasIn = this.wasInIsland;
    this.wasInIsland = inIsland;
    if (inIsland && !wasIn) {
      if (this.fsm.state === "miku") this.greeting.hover();
      this.fsm.mouseEntered();
      this.notices.pointer(true);
      this.ribbonHover(true);
    }
    if (!inIsland && wasIn) {
      this.ribbonHover(false);
      this.fsm.mouseLeft();
      this.notices.pointer(false);
    }

    // Bot hover → love
    const overBot = State.mode === "expanded" && State.stateOverride == null && this.isBotHit(x, y);
    if (overBot && !this.botHovering) this.botHoverIn(x, y);
    if (!overBot && this.botHovering) this.cancelBotHover();
    this.botHovering = overBot;
    if (this.botHovering) {
      const d = Math.hypot(x - this.botHoverStart.x, y - this.botHoverStart.y);
      if (d > 40) {
        this.botHoverStart = { x, y };
        this.scheduleLove();
      }
    }

    this.ensureRunning();
  }

  /** The greeting draws a Miku of its own: not that one. */
  private canDragOut(): boolean {
    if (State.mode === "hidden" || !this.desktop.canPickUp()) return false;
    return !(State.mode === "expanded" && State.view === "greeting");
  }

  private isBotHit(x: number, y: number): boolean {
    // Out on the desktop, the island's Mochi is invisible: nothing to hit.
    if (State.mochiOnDesktop) return false;
    // The deck and the update card draw their own full-length Miku: hers is the box to hit.
    const own = State.mode !== "expanded" ? null
      : State.view === "overview" ? ".dk-miku" : State.view === "update" ? ".up-miku" : null;
    const drawn = own ? this.root.querySelector(own)?.getBoundingClientRect() : null;
    if (drawn) return x >= drawn.left && x <= drawn.right && y >= drawn.top && y <= drawn.bottom;
    const rect = this.islandRect();
    const cx = rect.x + this.botCx.value;
    const cy = rect.y + this.botCy.value;
    const radius = this.botSize.value / 2;
    return (x - cx) ** 2 + (y - cy) ** 2 <= radius * radius;
  }

  private botHoverIn(x: number, y: number) {
    if (performance.now() / 1000 - this.lastLoveTime < 6) return;
    this.botHoverStart = { x, y };
    this.engine.blink();
    this.engine.tgEs = 1.08;
    Sound.play("hover");
    this.scheduleLove();
  }

  private scheduleLove() {
    if (this.botHoverTimer != null) window.clearTimeout(this.botHoverTimer);
    this.botHoverTimer = window.setTimeout(() => {
      this.botHoverTimer = null;
      if (!this.botHovering || State.stateOverride != null) return;
      if (performance.now() / 1000 - this.lastLoveTime < 6) return;
      this.lastLoveTime = performance.now() / 1000;
      this.engine.triggerEmote("love");
      Sound.play("love");
    }, 1900);
  }

  private cancelBotHover() {
    if (this.botHoverTimer != null) window.clearTimeout(this.botHoverTimer);
    this.botHoverTimer = null;
    this.engine.tgEs = 1;
  }

  // ── Frame loop ──────────────────────────────────────────────────────────────

  ensureRunning() {
    if (this.running) return;
    this.running = true;
    this.lastFrame = performance.now();
    requestAnimationFrame(this.frame);
  }

  private frame = (nowMs: number) => {
    // rAF's stamp is the frame's start, which can fall before the
    // performance.now() taken in ensureRunning: never step backwards.
    const dt = Math.max(0, Math.min(0.05, (nowMs - this.lastFrame) / 1000));
    if (State.mode === "expanded" && nowMs - this.lastFrame > 250 && this.lastFrame > 0) void Bridge.log(`[drop-dbg ${Math.round(nowMs)}] frame gap ${Math.round(nowMs - this.lastFrame)} ms (view ${State.view})`);
    this.lastFrame = nowMs;

    this.width.step(dt, nowMs);
    this.height.step(dt, nowMs);
    this.radius.step(dt, nowMs);
    this.applyGeometry();

    if (this.dirty) {
      this.dirty = false;
      this.syncDom();
    }

    this.updateBotTargets();
    this.botCx.step(dt);
    this.botCy.step(dt);
    this.botSize.step(dt);

    if (this.holo) {
      const gctx = ctx2d(this.greetingCanvas);
      if (gctx) {
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        if (this.greetingCanvas.width !== Math.round(EXPANDED_W * dpr)) {
          this.greetingCanvas.width = Math.round(EXPANDED_W * dpr);
          this.greetingCanvas.height = Math.round(150 * dpr);
        }
        gctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        this.greeting.draw(gctx);
      }
    } else {
      // Kept running even while the drop canvas is up, so the island's own Mochi
      // is already in the right place the moment the canvas fades out.
      this.drawBot(dt);
    }


    tickMiniBots(dt);
    // A ticker scroll that loses its frames freezes mid-way, rows overlapping.
    const viewAnimating = this.views.get(State.view)?.tick?.(nowMs) === true;
    this.updateCountdown(nowMs);

    // The weather behind the content (snow on Snow Miku, petals on Sakura, the
    // classic clean): asked every frame, so a wardrobe pick lands at once.
    // Hidden, nothing falls — the closed island is a notch, not a sky.
    const weather = State.mode === "hidden" ? "none" : ambientFor(
      State.variantPreview ?? this.variants.get(parseVariant(State.settings.mikuVariant)),
    );
    this.ambient.set(weather);
    this.ambientCanvas.classList.toggle("on", this.ambient.active);
    this.ambient.setSky(this.skyNow());
    this.ambient.step(dt);

    // Music chrome: while she dances, the island's small dots and the clock
    // glow with the beat — `--beat` for the CSS, quantised so the style write
    // happens ~40 times a second at most.
    const beat = State.mode === "hidden" ? 0 : Math.round(this.engine.beatPulse * 40) / 40;
    if (beat !== this.lastBeat) {
      this.lastBeat = beat;
      this.islandEl.style.setProperty("--beat", beat.toFixed(3));
    }

    // The working session, read about twice a minute: agents at it for the
    // better part of an hour earn a mention of a break.
    if (nowMs - this.breakCheckedAt > 30_000) {
      this.breakCheckedAt = nowMs;
      const st = State.effectiveState;
      const active = !State.paused && (st === "working" || st === "thinking" || st === "searching");
      if (this.breakTracker.update(active, nowMs)) {
        this.ritual({ kind: "break", minutes: Math.round(BREAK_AFTER_MS / 60_000) });
      }
    }

    // Nothing is drawn while the island is hidden, so nothing may keep the loop
    // alive either. This used to read `... || this.engine.busy || State.mode !==
    // "hidden"`, and engine.busy is permanently true for any state with a
    // looping animation — breathing, ratelimit sweat, sleeping z's, the search
    // sweep — so a hidden island went on burning frames in exactly the states it
    // spends most of its life in. Geometry still has to finish retracting.
    const settling =
      this.width.animating || this.height.animating || this.radius.animating;
    const botMoving = !this.botCx.settled || !this.botCy.settled || !this.botSize.settled;
    // Closed, only the folding — and Mochi reaching his place in the closed island.
    // The mini bots breathe on their own, and their engines are not this one:
    // without them here, a compact island whose tasks are all "working" stopped
    // its loop and left them frozen mid-breath.
    const busy = State.mode === "hidden"
      ? settling || (closedIsland(State.settings.closedIsland) === "mochi" &&
        (botMoving || nowMs < this.closedAwakeUntil))
      : settling ||
        !this.botCx.settled || !this.botCy.settled || !this.botSize.settled ||
        this.holo || this.engine.busy || miniBotCount() > 0 ||
        viewAnimating || this.ambient.active;

    if (busy) {
      requestAnimationFrame(this.frame);
    } else {
      this.running = false;
      Sound.idle();
    }
  };

  private updateBotTargets() {
    let p = botPosition(State.mode, State.view, this.height.value);
    // The closed island with Mochi in it, as on a Mac without a notch.
    if (State.mode === "hidden" && closedIsland(State.settings.closedIsland) === "mochi") {
      // The synth strip: her head at the left end, the equaliser and text after it.
      p = { cx: SYNTH_BOT_X, cy: this.height.value / 2, diameter: CLOSED_BOT_D, opacity: 1 };
    }
    this.botCx.target = p.cx;
    this.botCy.target = p.cy;
    this.botSize.target = p.diameter / 0.6;

    const greetingActive = State.mode === "expanded" && State.view === "greeting";
    // The drop canvas draws its own Mochi; two of them would overlap. Out on the
    // desktop, he isn't here at all.
    const away = State.mochiOnDesktop;
    // The deck and the update card draw their own full-length Miku
    // (views/deck.ts, views/update.ts); two of them would overlap.
    const deck = State.mode === "expanded" && (State.view === "overview" || State.view === "update");
    const visible = p.opacity > 0 && !this.holo && !away && !deck;
    this.botCanvas.style.opacity = visible ? "1" : "0";

    if (State.mode === "expanded" && !greetingActive && !away && !deck) {
      const d = p.diameter;
      const color = botGlowColor(State.effectiveState);
      const opacity = botGlowOpacity(State.effectiveState);
      const cx = this.botCx.value;
      const cy = this.botCy.value;
      // A still frame writes nothing: the glow only changes with the colour,
      // the size, the place or the state's opacity.
      const key = `${color}|${d}|${cx}|${cy}|${opacity}`;
      if (key !== this.glowKey || !this.glowVisible) {
        this.glowKey = key;
        this.glowVisible = true;
        this.botGlow.style.display = "block";
        this.botGlow.style.width = `${d * 2.2}px`;
        this.botGlow.style.height = `${d * 2.2}px`;
        this.botGlow.style.left = `${cx - d * 1.1}px`;
        this.botGlow.style.top = `${cy - d * 1.1}px`;
        this.botGlow.style.background = `radial-gradient(circle, ${color} 0%, transparent 62%)`;
        this.botGlow.style.opacity = String(opacity);
      }
    } else if (this.glowVisible) {
      this.glowVisible = false;
      this.botGlow.style.display = "none";
    }
  }

  private drawBot(dt: number) {
    const size = this.botSize.value;
    const w = Math.max(1, Math.round(size));
    const hCss = w + BOT_OVERHANG;
    const wCss = w + BOT_SIDE * 2;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    // Drawn at the current ratio, so a bitmap sized for another monitor's
    // would show Mochi too big and cut, or too small.
    if (this.canvasPx !== w || this.canvasDpr !== dpr) {
      this.canvasPx = w;
      this.canvasDpr = dpr;
      this.botCanvas.width = Math.round(wCss * dpr);
      this.botCanvas.height = Math.round(hCss * dpr);
      this.botCanvas.style.width = `${wCss}px`;
      this.botCanvas.style.height = `${hCss}px`;
    }
    // The springs settle: strings identical to the last frame's would only be
    // re-parsed by the CSS engine.
    const left = `${this.botCx.value - wCss / 2}px`;
    const top = `${this.botCy.value - BOT_OVERHANG / 2 - hCss / 2}px`;
    if (left !== this.botLeftKey) {
      this.botLeftKey = left;
      this.botCanvas.style.left = left;
    }
    if (top !== this.botTopKey) {
      this.botTopKey = top;
      this.botCanvas.style.top = top;
    }

    const ctx = this.botCtx ?? (this.botCtx = this.botCanvas.getContext("2d"));
    if (!ctx) return;

    const focus = State.focusTask;
    // A new Miku waits: over an idle or sleeping Mochi, the blue and the arrow
    // badge (whats-new.ts). Anything Mochi has to say comes first.
    this.engine.setUpdateHint(this.updateHintOn() ? UPDATE_BLUE_RGB : null);
    // While a plan card is open Mochi wears the plan's colour, like its pill.
    this.engine.bodyColor = planCardOpen()
      ? hexToRGB(openPlanColor())
      : this.engine.showsUpdateHint
        ? UPDATE_BLUE_RGB
        : focus?.isIntegration
          ? hexToRGB(focus.color)
          : null;
    this.engine.particleOverhang = BOT_OVERHANG;
    this.engine.lookX = this.lookX();
    this.engine.lookY = this.lookY();
    if (this.engine.morph > 0.3) {
      this.engine.slotHTarget = State.fileDragOver ? 0.2 : 0;
    } else {
      this.engine.slotHTarget = 0;
      if (this.engine.morph < 0.05) {
        this.engine.slotH = 0;
        this.engine.slotHVel = 0;
      }
    }
    // Only the main Mochi is dressed — the one of the main tool's pill (Settings →
    // Active pills): a focused integration pill shows its own colours.
    const mainFocused = State.focusId == null || State.focusId === State.mainPillId;
    const showOutfit = mainFocused || State.mode !== "expanded";
    const outfit = this.seasons.get(parseOutfit(State.settings.mochiOutfit));
    this.engine.setOutfit(showOutfit ? outfit : "none", true);
    // Which Miku: the wardrobe's choice, or the season's. Asked every frame, so
    // picking one in the wardrobe shows at once.
    this.engine.setVariant(State.variantPreview
      ?? this.variants.get(parseVariant(State.settings.mikuVariant)));
    // Dances while music plays: always in the compact island, expanded only on
    // the music pill's card (BotCanvasView, macOS). Asked every frame.
    this.engine.setDancing(islandDances({
      music: State.spotifyPlaying,
      state: State.effectiveState,
      mode: State.mode,
      view: State.view,
      focusId: State.focusTask?.id,
    }));
    // The system-audio watch follows the same rule: on while music plays and a
    // dance is welcome, off the moment it is not (music.rs runs one capture).
    const watchOn = desktopDances(State.spotifyPlaying, State.effectiveState) && !State.paused;
    if (watchOn !== this.musicWatch) {
      this.musicWatch = watchOn;
      void Bridge.setMusicWatch(watchOn);
    }

    // In the mini notch she is a face: her whole figure there is a smudge.
    this.engine.faceOnly = State.mode !== "expanded";
    this.engine.update(dt);
    // Cleared in device pixels, the whole canvas. At a fractional scale (150 %)
    // the canvas is a whole number of pixels but `hCss * dpr` is not: clearing
    // in CSS units left the last row half-cleared, and whatever once passed
    // through it (a hat in a roll) piled up there into a coloured bar.
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.botCanvas.width, this.botCanvas.height);
    ctx.setTransform(dpr, 0, 0, dpr, BOT_SIDE * dpr, 0);
    ctx.save();
    this.engine.applyDance(ctx, w, hCss);
    this.engine.draw(ctx, w, hCss);
    ctx.restore();
  }

  /** BotCanvasView.lookX / lookY — tanh of the distance to the bot. */
  private lookX(): number {
    // In the closed island the cursor isn't followed: he looks around by himself.
    if (State.mode === "hidden") return this.closedLook.x;
    const rect = this.islandRect();
    const botScreenX = rect.x + this.botCx.value;
    return Math.tanh((State.mouse.x - botScreenX) / 260);
  }

  private lookY(): number {
    if (State.mode === "hidden") return this.closedLook.y;
    return -Math.tanh((State.mouse.y - this.botCy.value) / 200);
  }

  private updateCountdown(nowMs: number) {
    // The state machine's own deadline, so the bar follows an auto-close delay
    // edited while the countdown runs.
    const dueAt = this.fsm.homeCollapseDueAt;
    const width = State.mode !== "expanded" || State.isPinned || dueAt == null
      ? "0px"
      : (() => {
        const autoClose = this.fsm.homeToPetitDelay;
        const windowS = Math.min(10, autoClose * 0.6);
        const remaining = (dueAt - nowMs) / 1000;
        return remaining < windowS ? `${Math.max(0, clamp(remaining / windowS, 0, 1) * 160)}px` : "0px";
      })();
    if (width !== this.countdownKey) {
      this.countdownKey = width;
      this.countdown.style.width = width;
    }
  }

  // ── DOM sync ────────────────────────────────────────────────────────────────

  private syncDom() {
    const expanded = State.mode === "expanded";
    const greetingActive = expanded && State.view === "greeting";

    const live = expanded && !greetingActive;
    this.contentEl.style.opacity = live ? "1" : "0";
    this.contentEl.style.pointerEvents = live ? "auto" : "none";
    this.header.el.style.pointerEvents = live ? "auto" : "none";
    this.greetingCanvas.style.display = this.holo ? "block" : "none";
    // The hologram has no island behind it (style.css, #island[data-holo]).
    this.islandEl.dataset.holo = this.holo ? "1" : "";

    // Leaving the greeting, however it ends, lets its sound fade out.
    if (this.greetingShown && !greetingActive) this.greeting.leave();
    this.greetingShown = greetingActive;
    // The deck has its own bar on top; the island's header steps aside for it.
    this.islandEl.dataset.view = State.view;
    this.header.sync();
    for (const [name, view] of this.views) {
      const on = name === State.view;
      view.el.classList.toggle("on", on);
      if (on) view.sync();
    }

    // Compact Claude plan indicator
    const showPlan = claudeCompactPillVisible();
    this.compactPlan.style.opacity = showPlan ? "1" : "0";
    this.compactPlan.style.pointerEvents = showPlan ? "auto" : "none";
    if (showPlan) {
      // Nothing else lives on the right of the compact island any more, so the
      // gauge keeps a fixed inset instead of dodging the mini grid.
      this.compactPlan.style.right = `${COMPACT_PLAN_RIGHT}px`;
      const pct = dominantPct(State.planUsage);
      const color = planColor(pct);
      this.compactPlan.style.setProperty("--plan", color);
      this.compactPlanLabel.textContent = pct != null ? `${Math.round(pct)}%` : "—";
    }

    this.updateClock();

    syncMiniBotStates(State.tasks);
    this.fsm.quickReturn = this.wantsLyricsPill();
    this.engine.setState(State.effectiveState);
  }

  /** The clock sits in the middle of the compact island, where the notch is on a Mac. */
  private updateClock() {
    this.updateClosed();
    this.notices?.sync();
    // An event five minutes away, when no card is up yet: its card grows out
    // of the capsule (notices.soon refuses while the island is open, and the
    // next tick tries again — an imminent event is never dropped silently).
    const due = Soon.dueCard(new Date());
    if (due && this.notices?.soon(due)) Soon.markTold(due);
    const on = State.mode === "compact" && State.settings.showClock;
    this.clockEl.style.opacity = on ? "1" : "0";
    // The compact island is only as wide as the notch (COMPACT_W): the clock gets
    // what is left between Miku's head and the plan gauge, and island.ts picks
    // the shape that fits that room instead of letting the line run underneath
    // either of them.
    const planOn = claudeCompactPillVisible();
    const gaugeW = planOn ? Math.max(40, Math.round(this.compactPlan.offsetWidth) || 48) : 0;
    const right = planOn ? COMPACT_PLAN_RIGHT + gaugeW + COMPACT_CLOCK_GAP : COMPACT_CLOCK_LEFT;
    this.clockEl.style.right = `${right}px`;
    if (!on) return;
    const now = new Date();
    // The weekday stays for the closed "Date & time" pill; the notch keeps the
    // date short so it can sit above the time in the narrow middle.
    const date = now.toLocaleDateString([], { day: "numeric", month: "short" });
    const time = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const room = Math.max(0, COMPACT_W - COMPACT_CLOCK_LEFT - right - 2);
    const fit = compactClock(date, time, room, (line) => this.clockTextWidth(line));
    this.clockEl.classList.toggle("stack", fit.stack);
    this.clockEl.classList.toggle("tight", fit.tight);
    if (this.clockEl.textContent !== fit.text) this.clockEl.textContent = fit.text;
  }

  /** Applies settings coming from Rust at boot. */
  applySettings() {
    // The closed island may have changed: what it shows, or whether it shows.
    this.closedKey = "";
    this.updateClosed();
    if (State.mode === "hidden") {
      this.animateGeometry(true);
      if (this.collapsed) this.sendCollapsedSize();
    }
    this.scheduleClosedLife();
    Sound.setEnabled(State.settings.soundEnabled);
    Sound.setVolume(State.settings.soundVolume);
    Sound.notifyChoices = State.settings.notifySounds ?? {};
    this.fsm.homeToPetitDelay = State.settings.autoCloseInterval;
    this.fsm.openOnHover = State.settings.openOnHover;
    State.notify();
    // ponytail: one timer for the life of the window; a minute is the clock's finest tick.
    this.clockTimer ??= window.setInterval(() => this.updateClock(), 10_000);
  }

  get panelSize() {
    return { w: PANEL_W, h: PANEL_H };
  }
}
