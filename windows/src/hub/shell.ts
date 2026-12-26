// The Miku window: the main menu (menu.ts), and one page at a time on the right
// of her, under a top bar (back, every section as its prop, the settings
// search). nav.ts says which page lives where.

import "./hub.css";
import { h, clear } from "../views/dom";
import { t, onLanguageChange } from "../i18n/i18n";
import { onEvent } from "../core/bridge";
import { FlowBridge, type FlowPrefs, type FlowStatus, type ModelsStatus, flowKeyId } from "../core/flow";
import { setVoiceLevel, setWindowShown } from "./hero";
import { button, icon, keyLabel } from "./ui";
import { searchSettings, type SettingsSearchHit } from "./search";
import { mainMenu } from "./menu";
import { updatePill } from "./update-pill";
import { SETTINGS_PARTS, pageTitle, resolve, sectionsFor, type Section, type SettingsPart } from "./nav";

/**
 * Every page id. Old ids never go away, so a `hub-page` event from the backend,
 * a search entry or a saved routine keeps working: nav.ts says where each lands.
 */
export type PageId =
  | "home" | "wardrobe" | "settings"
  | "dictation" | "notes" | "styles" | "words" | "settingsView" | "islandSettings"
  | "notch" | "mail" | "remember" | "routines"
  | "insights" | "dictionary" | "snippets" | "flowsettings"
  | "general" | "pills" | "agents" | "chat" | "voice" | "shortcuts"
  | "mailOverview" | "mailRules" | "mailBanned" | "mailVIP";

/** What a page gets to draw itself and reach the rest of the window. */
export interface HubContext {
  status: FlowStatus;
  navigate(page: PageId): void;
  /** Reads the status again (prefs, models). */
  refresh(): Promise<FlowStatus>;
  /** Saves new preferences and keeps them as the window's. */
  setPrefs(change: (p: FlowPrefs) => void): Promise<void>;
  /** The page's title and line. A tabbed page already has them: only the actions are taken. */
  hero(page: PageId, title: string, subtitle: string | null, actions?: HTMLElement[], compact?: boolean): HTMLElement;
  /** Set by a page: called when the page is left. */
  onLeave?: () => void;
}

/** Extra ways a page can be asked to draw. `bandless`: the title and the tabs
 * are already on the page, so it draws its body only. */
export interface FlowPageOpts {
  bandless?: boolean;
}

export type FlowPageRenderer = (container: HTMLElement, ctx: HubContext, opts?: FlowPageOpts) => void | Promise<void>;

export interface HubOptions {
  version: string;
  flowPages: Partial<Record<PageId, FlowPageRenderer>>;
  /** Draws the pages the island's settings own: "pills", "agents" and the eight parts of Settings. */
  renderNotch(view: "pills" | "agents" | SettingsPart, container: HTMLElement, ctx: HubContext): Promise<void>;
}

const DEFAULT_STATUS: FlowStatus = {
  prefs: {
    enabled: false, key: "right_ctrl", keyCombo: [], edge: "bottom", mic: "", keepDays: 30, cleanup: false,
    defaultStyle: "natural", summaryEngine: "claude", openAtLaunch: false, voice: false, voiceOutput: "system", voiceGender: "female", muteOthers: true,
  },
  models: { parakeet: { state: "missing" }, downloadMb: 700 },
  keys: "ok",
  hasClaudeKey: false,
  mics: [],
  platform: navigator.userAgent.includes("Windows") ? "windows" : "linux",
  autostarted: false,
};

/** Most search hits shown at once. */
const HITS = 7;

function pageHead(title: string, subtitle: string | null, actions: HTMLElement[] = []): HTMLElement {
  return h("div", { class: "mb-head" },
    h("div", {}, h("h1", { text: title, tabindex: "-1" }), subtitle ? h("p", { text: subtitle }) : null),
    ...actions,
  );
}

/** The app's switches carry no name of their own; they take their row's title. */
function nameSwitches(page: HTMLElement) {
  for (const sw of page.querySelectorAll<HTMLElement>(".switch")) {
    sw.setAttribute("aria-pressed", String(sw.classList.contains("on")));
    if (sw.getAttribute("aria-label")) continue;
    const title = sw.closest(".hub-row, .row, .hub-list-row, .hub-card")?.querySelector(".title, .lyr-name, label, b, .grow");
    sw.setAttribute("aria-label", title?.textContent || t("On"));
  }
}

export async function startHub(root: HTMLElement, opts: HubOptions) {
  document.body.classList.add("hub-window");
  // The window is created hidden and only shown and hidden afterwards: its
  // canvases animate only while it is on screen (#792).
  await onEvent<boolean>("hub-visible", (shown) => {
    setWindowShown(shown);
    if (shown) void menu.refresh();
    // Hidden by a second X while "to the tray or quit?" was up: not there next time.
    else document.querySelector<HTMLButtonElement>(".hub-close-ask .hub-close-cancel")?.click();
  });
  // While you dictate: the loudest of the pill's bands.
  await onEvent<number[]>("flow-bands", (bands) => setVoiceLevel(Math.max(0, ...bands)));
  const shown = await FlowBridge.hubShown();
  if (shown !== null) {
    setWindowShown(shown);
    // The event above can race its listener: a hub shown before the page
    // finished loading emits into the void, and the page then paints dead
    // canvases. A slow re-ask stands in — `setWindowShown` only acts when the
    // answer changes. (Only under Tauri: outside it the answer is always
    // null, and the timer would hold a test process open for nothing.)
    let shownSynced = shown;
    const resync = window.setInterval(() => {
      void FlowBridge.hubShown().then((now) => {
        if (now !== null && now !== shownSynced) {
          shownSynced = now;
          setWindowShown(now);
        }
      });
    }, 5000);
    (resync as unknown as { unref?: () => void }).unref?.();
  }

  let status: FlowStatus = (await FlowBridge.status()) ?? DEFAULT_STATUS;
  const sections = sectionsFor(status.platform);
  /** The page drawn, "home" while the menu is up. */
  let current: PageId = "home";
  let section: Section | null = null;
  let part: SettingsPart = "general";
  let leave: (() => void) | undefined;
  let rendering = 0;

  const scroll = h("div", { class: "hub-scroll" });

  const dictationKey = () => keyLabel(status.keys === "wayland" ? "wayland" : flowKeyId(status.prefs), status.platform);

  /** The line under her feet. */
  function statusText(): string {
    const models = status.models.parakeet.state;
    if (!status.prefs.enabled) return t("Dictation is off");
    if (models !== "ready") return models === "downloading" ? t("Downloading the voice model…") : t("Download the voice model to dictate");
    if (status.keys !== "ok" && status.keys !== "wayland") return t("Use the pill's microphone to dictate");
    return t("Ready · hold {0}", { 0: dictationKey() });
  }

  const menu = mainMenu(sections, {
    windows: status.platform === "windows",
    pick: (s) => void show(s.tabs?.[0].id ?? s.id),
    back: () => close(),
    rest: statusText,
  });

  function close() {
    leave?.();
    leave = undefined;
    rendering++;
    current = "home";
    panel.inert = true;
    menu.close(section);
  }

  /** A page's own context: what it sets after being left is left at once. */
  function pageContext(token: number, head: HTMLElement | null): HubContext {
    return {
      get status() {
        return status;
      },
      navigate: (page) => void show(page),
      refresh: async () => {
        status = (await FlowBridge.status()) ?? status;
        menu.say();
        return status;
      },
      setPrefs: async (change) => {
        const next = { ...status.prefs };
        change(next);
        status = { ...status, prefs: next };
        menu.say();
        await FlowBridge.setPrefs(next);
      },
      hero: (_page, title, subtitle, actions = []) => {
        if (!head) return pageHead(title, subtitle, actions);
        head.append(...actions);
        return h("div", { style: "display:none" });
      },
      get onLeave() {
        return leave;
      },
      set onLeave(fn) {
        if (token === rendering) leave = fn;
        else fn?.();
      },
    };
  }

  function tabRow(s: Section, page: PageId): HTMLElement {
    const el = h("div", { class: "hub-tabs" });
    for (const tab of s.tabs ?? []) {
      const b = h("button", {
        class: tab.id === page ? "hub-tab on" : "hub-tab",
        text: tab.title(),
        onclick: () => void show(tab.id, undefined, true),
      });
      if (tab.id === page) b.setAttribute("aria-current", "page");
      el.append(b);
    }
    return el;
  }

  function partNav(): HTMLElement {
    const el = h("nav", { "aria-label": t("Settings sections") });
    // What a search for the island itself lands on.
    el.dataset.anchor = "notch.all";
    for (const p of SETTINGS_PARTS) {
      const b = h("button", { text: p.title(), onclick: () => void show("settings", undefined, true, undefined, p.id) });
      if (p.id === part) b.setAttribute("aria-current", "page");
      el.append(b);
    }
    return el;
  }

  async function show(
    target: string,
    anchor?: string,
    focusNav = false,
    rowLabel?: string,
    wantedPart?: SettingsPart,
  ) {
    const to = resolve(target, anchor);
    if (to === "menu") return close();
    if (!to || !sections.includes(to.section)) return;
    leave?.();
    leave = undefined;
    current = to.page;
    section = to.section;
    const onSettings = to.page === "settings";
    if (onSettings) part = wantedPart ?? to.part ?? part;
    menu.show(section);
    panel.inert = false;

    const token = ++rendering;
    const page_ = h("div", { class: "hub-page" });
    // A page that merges tabs reads this to open the one a search hit named.
    page_.dataset.openTab = target;
    let body = page_;
    let head: HTMLElement | null = null;
    if (onSettings) {
      head = pageHead(section.title(), null);
      body = h("div", { class: "mb-body", id: "settings-root" });
      page_.append(head, h("div", { class: "mb-set" }, partNav(), body));
    } else if (section.tabs) {
      const tab = section.tabs.find((x) => x.id === to.page)!;
      const dictation = tab.id === "dictation";
      head = pageHead(
        tab.title(),
        dictation ? t("Hold {0} anywhere, speak, let go: it's pasted.", { 0: dictationKey() }) : tab.sub?.() ?? null,
        dictation ? [button(t("Set the key"), () => void show("settings", "flow.keys"), "", true)] : [],
      );
      body = h("div", { class: "mb-body", id: "settings-root" });
      page_.append(head, tabRow(section, to.page), body);
    }
    // The page goes up before its answers come back: the title and tabs paint
    // at once on the click, the body fills in behind the await.
    clear(scroll);
    scroll.append(page_);
    scroll.scrollTop = 0;
    const ctx = pageContext(token, head);
    try {
      const renderer = onSettings ? undefined : opts.flowPages[to.page];
      if (renderer) await renderer(body, ctx, { bandless: !!section.tabs });
      else await opts.renderNotch(onSettings ? part : (to.page as "pills" | "agents"), body, ctx);
    } catch (err) {
      // A page that cannot build says so instead of standing there blank.
      console.error(`[miku] page ${to.page} failed to draw`, err);
      if (token === rendering) body.append(h("div", { class: "hint", text: t("This page could not be drawn.") }));
    }
    if (token !== rendering) return;
    nameSwitches(page_);

    const box = to.anchor ? page_.querySelector<HTMLElement>(`[data-anchor="${to.anchor}"]`) : null;
    if (box) {
      // A search hit on a label lands on its row, not only on the box around it.
      const row = rowLabel
        ? [...box.querySelectorAll<HTMLElement>(".title, label, .lyr-name")].find((x) => x.textContent === rowLabel)?.closest<HTMLElement>(".hub-row, .row")
        : null;
      const landing = row ?? box;
      landing.scrollIntoView?.({ behavior: "smooth", block: "center" });
      landing.classList.remove("hub-card-glowing");
      void landing.offsetWidth;
      landing.classList.add("hub-card-glowing");
      (landing.querySelector<HTMLElement>("button, select, input") ?? page_.querySelector<HTMLElement>("h1"))?.focus?.({ preventScroll: true });
    } else {
      const at = focusNav ? page_.querySelector<HTMLElement>(onSettings ? ".mb-set nav [aria-current]" : ".hub-tab.on") : null;
      (at ?? page_.querySelector<HTMLElement>("h1"))?.focus?.({ preventScroll: true });
    }
  }

  // ── Settings search: a combobox at the end of the top bar ──
  const input = h("input", {
    class: "hub-search-input",
    type: "text",
    placeholder: t("Search settings"),
    "aria-label": t("Search settings"),
    spellcheck: "false",
    role: "combobox",
    "aria-expanded": "false",
    "aria-controls": "hub-hits",
  }) as HTMLInputElement;
  const results = h("div", { class: "hub-search-results", id: "hub-hits", role: "listbox", style: "display:none" });
  const searchBox = h("div", { class: "hub-search" }, icon("search"), input);
  searchBox.querySelector("svg")?.classList.add("hub-search-icon");
  let hits: SettingsSearchHit[] = [];
  let pick = 0;

  function search() {
    const query = (input.value ?? "").trim();
    hits = query
      ? searchSettings(query, pageTitle)
        .filter((hit) => status.platform === "windows" || !hit.entry.id.startsWith("mail."))
        .slice(0, HITS)
      : [];
    pick = Math.max(0, Math.min(pick, hits.length - 1));
    results.style.display = query ? "" : "none";
    input.setAttribute("aria-expanded", String(!!query));
    clear(results);
    hits.forEach((hit, i) => {
      const where = pageTitle(hit.entry.page, hit.entry.id);
      const row = h("button", { class: "hub-search-row", id: `hub-hit${i}`, role: "option", tabindex: "-1", onclick: () => take(i) },
        h("div", { class: "hub-search-row-text" },
          h("div", { class: "hub-search-row-title", text: hit.label ?? t(hit.entry.title) }),
          h("div", { class: "hub-search-row-subtitle", text: hit.label ? `${where} › ${t(hit.entry.title)}` : where }),
        ));
      row.setAttribute("aria-selected", String(i === pick));
      results.append(row);
    });
    if (query && !hits.length) results.append(h("div", { class: "hub-search-empty", text: t("No setting found") }));
    if (hits.length) input.setAttribute("aria-activedescendant", `hub-hit${pick}`);
    else input.removeAttribute("aria-activedescendant");
  }
  const done = () => {
    input.value = "";
    pick = 0;
    search();
  };
  function take(i: number) {
    const hit = hits[i];
    done();
    if (hit) void show(hit.entry.page, hit.entry.id, false, hit.label);
  }
  input.addEventListener("input", () => {
    pick = 0;
    search();
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (hits.length) {
        pick = (pick + (e.key === "ArrowDown" ? 1 : hits.length - 1)) % hits.length;
        search();
      }
    } else if (e.key === "Enter") {
      take(pick);
    } else if (e.key === "Escape" && input.value) {
      e.preventDefault();
      done();
    }
  });
  document.addEventListener("pointerdown", (e) => {
    if (input.value && !(e.target as Element).closest?.(".hub-topbar-search")) done();
  });
  window.addEventListener("keydown", (e) => {
    const open = document.body.classList.contains("hub-open");
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (open) input.focus();
      else void show("settings").then(() => input.focus());
    } else if (e.key === "Escape" && open && !e.defaultPrevented) {
      close();
    }
  });

  const panel = h("main", { class: "hub-panel" },
    h("div", { class: "mb-top" }, menu.back, menu.nav, h("div", { class: "hub-topbar-search" }, searchBox, results)),
    scroll,
  );
  panel.inert = true;
  clear(root);
  root.append(menu.bg, menu.el, menu.arc, menu.line, menu.foot, panel, updatePill(opts.version));

  onLanguageChange(() => {
    input.placeholder = t("Search settings");
    input.setAttribute("aria-label", t("Search settings"));
    if (input.value?.trim()) search();
  });

  void onEvent<string>("hub-page", (page) => void show(page));
  // The window's X: to the tray, or quit Miku altogether.
  void onEvent("hub-close-asked", () => askClose());
  void onEvent<FlowPrefs>("flow-prefs", (prefs) => {
    status = { ...status, prefs };
    menu.say();
  });
  void onEvent<ModelsStatus>("speech-models", (models) => {
    status = { ...status, models };
    menu.say();
  });
  return {
    redraw: () => {
      menu.relabel();
      if (current !== "home") void show(current);
    },
    current: () => current,
  };
}

/** "To the tray or quit?", over the window. Escape or a click outside is Cancel. */
function askClose() {
  if (document.querySelector(".hub-close-ask")) return;
  let overlay: HTMLElement;
  const answer = (choice: "tray" | "quit" | "cancel") => {
    overlay.remove();
    document.removeEventListener("keydown", onKey);
    void FlowBridge.hubClose(choice);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    answer("cancel");
  };
  const tray = h("button", { class: "hub-close-tray", onclick: () => answer("tray") }, t("Minimize to tray"));
  const box = h("div", { class: "hub-close-box", role: "dialog", "aria-modal": "true", "aria-labelledby": "hub-close-title" },
    h("h2", { id: "hub-close-title", text: t("Close the Miku window?") }),
    h("p", { text: t("In the tray, Miku keeps the island, your agents and dictation running.") }),
    h("div", { class: "hub-close-actions" },
      h("button", { class: "hub-close-cancel", onclick: () => answer("cancel") }, t("Cancel")),
      h("button", { class: "hub-close-quit", onclick: () => answer("quit") }, t("Quit")),
      tray,
    ),
  );
  overlay = h("div", { class: "hub-close-ask", onclick: (e: Event) => { if (e.target === overlay) answer("cancel"); } }, box);
  document.addEventListener("keydown", onKey);
  document.body.append(overlay);
  tray.focus();
}
