// The Mail section of the Miku window (classic Outlook): the automatic sorting and its
// journal, the rules, the banned words and the VIPs. Port of MailHubPages.swift; what they
// decide lives in src-tauri/src/mail/triage.rs.

import { h, clear } from "../../views/dom";
import { t } from "../../i18n/i18n";
import {
  MAIL_BLUE, MAIL_FIELDS, MailBridge, fieldTitle, journalLine, nameOf, reasonLine, ruleLine, ruleName,
  type MailAction, type MailField, type MailSettings, type TriageView,
} from "../../core/mail";
import type { HubContext } from "../shell";
import { emptyState } from "../hero";
import { button, card, divider, icon, iconButton, label, row, select, toggle } from "../ui";

const EMPTY: TriageView = {
  settings: { autoSort: false, autoSortSince: null, banned: [], vip: [], rules: [] },
  journal: [], today: { sorted: 0, junk: 0, important: 0 }, windows: true, outlookOpen: false,
};

async function load(): Promise<TriageView> {
  return (await MailBridge.triage()) ?? EMPTY;
}

function save(settings: MailSettings) {
  void MailBridge.setTriage(settings);
}

function input(placeholder: string, onEnter?: () => void): HTMLInputElement {
  const el = h("input", { class: "hub-input", placeholder }) as HTMLInputElement;
  if (onEnter) el.addEventListener("keydown", (e) => e.key === "Enter" && onEnter());
  el.style.flex = "1";
  return el;
}

function time(ms: number, withDay = false): string {
  try {
    return new Intl.DateTimeFormat(document.documentElement.lang || undefined, withDay
      ? { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }
      : { hour: "2-digit", minute: "2-digit" }).format(new Date(ms));
  } catch {
    return new Date(ms).toLocaleTimeString();
  }
}

// ── The page: the switch and the journal, then rules, banned words and VIPs ──

export async function mailPage(page: HTMLElement, ctx: HubContext) {
  page.append(ctx.hero("mail", t("Mail"),
    t("Miku sorts your Outlook inboxes: VIPs first, then banned words, then your rules. It never deletes a message.")));
  const body = h("div", { class: "mb-body" });
  page.append(body);
  // Redrawn in place: going through the shell would scroll back to the top.
  const redraw = async () => {
    const view = await load();
    clear(body);
    drawOverview(body, view, () => void redraw());
    drawRuleList(body, view);
    drawChips(body, view, "banned", t("Banned words"),
      t("A message whose sender, subject or text holds one of these words or addresses goes straight to Junk. Whole words only: “sale” does not catch “Salesforce”."),
      t("A word, a phrase or an address"),
      t("No banned words. Add a word, or click “Always ignore this sender” on a message in the island."), "#FF453A");
    drawChips(body, view, "vip", t("VIP"),
      t("Messages from these addresses or domains are always flagged important, and no rule ever moves them."),
      t("paul@client.com or @client.com"), t("No VIPs yet. Add an address, or a whole domain with @."), "#F5A524");
  };
  await redraw();
}

function drawOverview(page: HTMLElement, view: TriageView, redraw: () => void) {
  const sortCard = card(row(t("Sort new messages automatically"),
    t("Only messages that arrive from now on, in every Outlook account. The classic Outlook must be open."),
    toggle(view.settings.autoSort, (on) => {
      save({ ...view.settings, autoSort: on });
      view.settings.autoSort = on;
    })));
  if (!view.windows) {
    sortCard.append(divider(), h("div", { class: "hub-note", text: t("Outlook is only reached on Windows.") }));
  } else if (!view.outlookOpen) {
    sortCard.append(divider(), h("div", { class: "hub-note", text: t("Outlook is closed: nothing is sorted until it is open.") }));
  }
  sortCard.dataset.anchor = "mail.autosort";
  page.append(sortCard);

  const { sorted, junk, important } = view.today;
  page.append(h("div", { class: "hub-note", text: t("Today {0} sorted: {1} to Junk, {2} marked important.", { 0: sorted, 1: junk, 2: important }) }));

  const journalHead = h("div", { class: "hub-row" }, label(t("Journal")));
  if (view.journal.length > 0) {
    journalHead.append(button(t("Clear"), () => {
      void MailBridge.clearJournal().then(redraw);
    }, "", true));
  }
  page.append(journalHead);
  const journal = card();
  if (view.journal.length === 0) {
    journal.append(emptyState(t("Nothing sorted yet. What Miku does to your messages shows up here, with an Undo."), "idle", MAIL_BLUE));
  }
  view.journal.forEach((e, i) => {
    if (i > 0) journal.append(divider());
    const undo = e.undone
      ? h("span", { class: "mail-dim", text: t("Undone") })
      : button(t("Undo"), () => void MailBridge.undo(e.id).then(redraw), "", true);
    journal.append(h("div", { class: "hub-list-row mail-journal" },
      h("div", { class: "grow" },
        h("div", {}, h("b", { text: nameOf(e.sender) }), h("span", { class: "mail-dim", text: `  ${e.subject}` })),
        h("div", { class: "mail-dim small", text: `${journalLine(e.action)} · ${reasonLine(e.reason)}` }),
      ),
      h("span", { class: "mail-dim", text: time(e.date) }),
      undo,
    ));
  });
  page.append(journal);
}

// ── Rules ────────────────────────────────────────────────────────────────────

type Kind = "junk" | "important" | "read" | "move";

function drawRuleList(page: HTMLElement, view: TriageView) {
  page.append(label(t("Rules")), h("div", { class: "hub-note", text: t("If a message matches, Miku does the action. The first rule that matches wins; VIPs and banned words come before.") }));

  let field: MailField = "sender";
  let kind: Kind = "junk";
  const value = input(t("newsletter, @shop.com, invoice…"), () => add());
  const mailbox = input(t("Mailbox name"), () => add());
  mailbox.style.display = "none";
  const action = (): MailAction | null => {
    switch (kind) {
      case "junk": return { kind: "junk" };
      case "important": return { kind: "important" };
      case "read": return { kind: "markRead" };
      case "move": return mailbox.value.trim() ? { kind: "move", mailbox: mailbox.value.trim() } : null;
    }
  };
  const add = () => {
    const v = value.value.trim();
    const a = action();
    if (!v || !a) return;
    const rules = [...view.settings.rules, {
      id: `${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 8)}`,
      name: ruleName(field, v, a), enabled: true, conditions: [{ field, value: v }], action: a,
    }];
    view.settings = { ...view.settings, rules };
    save(view.settings);
    value.value = "";
    mailbox.value = "";
    drawRules();
  };
  const fields = select(MAIL_FIELDS.map((f) => [f, fieldTitle(f)] as [MailField, string]), field, (f) => (field = f));
  const kinds = select<Kind>([
    ["junk", ruleLine({ kind: "junk" })],
    ["important", ruleLine({ kind: "important" })],
    ["read", ruleLine({ kind: "markRead" })],
    ["move", t("Move to mailbox…")],
  ], kind, (k) => {
    kind = k;
    mailbox.style.display = k === "move" ? "" : "none";
  });
  page.append(card(
    h("div", { class: "hub-row mail-rule-line" }, h("b", { class: "mail-if", text: t("If") }), fields, h("span", { class: "mail-dim", text: t("contains") }), value),
    h("div", { class: "hub-row mail-rule-line" }, h("b", { class: "mail-if", text: t("Then") }), kinds, mailbox, h("span", { class: "grow" }), button(t("Add"), add, "primary")),
  ));

  const list = card();
  list.dataset.anchor = "mail.rules";
  page.append(list);
  const drawRules = () => {
    clear(list);
    if (view.settings.rules.length === 0) {
      list.append(emptyState(t("No rules yet. Example: if the sender contains “newsletter”, move to Junk."), "idle", "#34D399"));
      return;
    }
    view.settings.rules.forEach((r, i) => {
      if (i > 0) list.append(divider());
      list.append(h("div", { class: "hub-list-row" },
        toggle(r.enabled, (on) => {
          view.settings = { ...view.settings, rules: view.settings.rules.map((x) => (x.id === r.id ? { ...x, enabled: on } : x)) };
          save(view.settings);
        }),
        h("span", { class: "grow", text: r.name }),
        iconButton("trash", t("Delete"), () => {
          view.settings = { ...view.settings, rules: view.settings.rules.filter((x) => x.id !== r.id) };
          save(view.settings);
          drawRules();
        }),
      ));
    });
  };
  drawRules();
}

// ── Banned words and VIPs ────────────────────────────────────────────────────

function drawChips(
  page: HTMLElement, view: TriageView, key: "banned" | "vip", title: string, about: string,
  placeholder: string, empty: string, color: string,
) {
  page.append(label(title), h("div", { class: "hub-note", text: about }));
  const chips = h("div", { class: "hub-chips" });
  const field = input(placeholder, () => add());
  const add = () => {
    const w = field.value.trim();
    const list = view.settings[key];
    if (!w || list.some((x) => x.toLowerCase() === w.toLowerCase())) return;
    view.settings = { ...view.settings, [key]: [...list, w] };
    save(view.settings);
    field.value = "";
    draw();
  };
  const draw = () => {
    clear(chips);
    const list = view.settings[key];
    if (list.length === 0) {
      chips.append(emptyState(empty, "idle", color));
      return;
    }
    for (const w of list) {
      const remove = h("button", { title: t("Delete"), "aria-label": t("Delete") });
      remove.append(icon("x"));
      remove.addEventListener("click", () => {
        view.settings = { ...view.settings, [key]: view.settings[key].filter((x) => x !== w) };
        save(view.settings);
        draw();
      });
      chips.append(h("span", { class: "hub-chip" }, h("span", { text: w }), remove));
    }
  };
  const chipsCard = card(h("div", { class: "hub-row" }, field, button(t("Add"), add, "primary")), chips);
  chipsCard.dataset.anchor = key === "banned" ? "mail.banned" : "mail.vip";
  page.append(chipsCard);
  draw();
}
