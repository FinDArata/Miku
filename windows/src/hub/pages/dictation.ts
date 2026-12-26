// Dictation: today's dictations with search and copy, the big numbers, and the
// way to the Notetaker. Until dictation is set up, the steps to get there.
// Port of FlowHubHome.swift.

import { h, clear } from "../../views/dom";
import { t } from "../../i18n/i18n";
import { onEvent } from "../../core/bridge";
import { FlowBridge, type FlowEntry, type FlowStats, flowKeyId } from "../../core/flow";
import type { HubContext } from "../shell";
import { emptyState, glowCard } from "../hero";
import { card, divider, iconButton, keyLabel, label, number, row, shortCount, toggle } from "../ui";
import { modelsControl } from "./flowsettings";
import { pageSave } from "../save";

function dayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function dayTitle(ms: number): string {
  const today = new Date();
  const yesterday = new Date(Date.now() - 86_400_000);
  if (dayKey(ms) === dayKey(today.getTime())) return t("Today");
  if (dayKey(ms) === dayKey(yesterday.getTime())) return t("Yesterday");
  return new Date(ms).toLocaleDateString(document.documentElement.lang || undefined, { weekday: "long", day: "numeric", month: "long" });
}

function time(ms: number): string {
  return new Date(ms).toLocaleTimeString(document.documentElement.lang || undefined, { hour: "2-digit", minute: "2-digit" });
}

export async function dictationPage(page: HTMLElement, ctx: HubContext) {
  const status = ctx.status;
  const key = keyLabel(status.keys === "wayland" ? "wayland" : flowKeyId(status.prefs), status.platform);
  const ready = status.prefs.enabled && status.models.parakeet.state === "ready";

  if (!ready) page.append(setup(ctx));

  const [history, stats] = await Promise.all([FlowBridge.history(), FlowBridge.stats()]);
  let entries: FlowEntry[] = history ?? [];
  let query = "";

  const note = h("div", { class: "hub-note", text: totals(stats) });
  page.append(note);

  const list = h("div", { style: "display:flex;flex-direction:column;gap:10px" });
  const search = h("input", { class: "hub-input", placeholder: t("Search dictations"), type: "search" }) as HTMLInputElement;
  search.addEventListener("input", () => {
    query = search.value.trim().toLowerCase();
    draw();
  });

  function draw() {
    clear(list);
    if (status.prefs.keepDays === 0) {
      list.append(emptyState(t("The history is off. Turn it on in Settings → Privacy.")));
      return;
    }
    const shown = query ? entries.filter((e) => e.text.toLowerCase().includes(query)) : entries;
    if (shown.length === 0) {
      list.append(emptyState(query ? t("No dictation matches.") : t("Your dictations will show here. Hold {0} in any app and speak.", { 0: key })));
      return;
    }
    let group: HTMLElement | null = null;
    let groupDay = "";
    for (const e of shown.slice(0, 300)) {
      const d = dayKey(e.date);
      if (d !== groupDay) {
        groupDay = d;
        group = card();
        list.append(h("div", { class: "mb-day", text: dayTitle(e.date) }), group);
      } else {
        group!.append(divider());
      }
      const tools = h("div", { class: "tools" },
        iconButton("copy", t("Copy"), () => void FlowBridge.copy(e.text)),
        iconButton("trash", t("Delete"), () => {
          void saveHistory(async () => {
            await FlowBridge.deleteEntry(e.id);
            entries = entries.filter((x) => x.id !== e.id);
            draw();
          });
        }),
      );
      group!.append(h("div", { class: "mb-say" },
        h("p", { text: e.text }),
        h("small", { text: e.app ? `${time(e.date)}, ${e.app}` : time(e.date) }),
        tools,
      ));
    }
  }

  const history_ = h("div", { class: "mb-body" },
    h("div", { class: "mb-hist" }, label(t("History")), search),
  );
  history_.dataset.anchor = "flow.history";
  const saveHistory = pageSave(history_);
  history_.append(list);
  page.append(history_);
  draw();

  const unlisten = await onEvent<FlowEntry | null>("flow-history", (entry) => {
    if (!entry) return;
    entries = [entry, ...entries.filter((x) => x.id !== entry.id)];
    draw();
    void FlowBridge.stats().then((s) => (note.textContent = totals(s)));
  });
  ctx.onLeave = () => unlisten();
}

function totals(stats: FlowStats | null): string {
  return t("{0} words so far, {1} words a minute, {2} days in a row.", {
    0: shortCount(stats?.all.words ?? 0),
    1: number(stats?.all.wordsPerMinute ?? 0),
    2: number(stats?.streak ?? 0),
  });
}

/** Until dictation works: turn it on, download the model. */
function setup(ctx: HubContext): HTMLElement {
  const status = ctx.status;
  const key = keyLabel(status.keys === "wayland" ? "wayland" : flowKeyId(status.prefs), status.platform);
  const body = h("div", { style: "display:flex;flex-direction:column;gap:12px" });
  body.append(
    h("div", { style: "font:700 17px var(--font)", text: t("Dictate anywhere on your computer") }),
    h("div", { class: "hub-note", style: "color:#b7bbc2;font-size:13px", text: t("Hold {0} in any app, speak, let go: your words are pasted where you type.", { 0: key }) }),
  );
  body.append(row(t("Turn on dictation"), null, toggle(status.prefs.enabled, (on) => {
    void ctx.setPrefs((p) => (p.enabled = on)).then(() => ctx.navigate("dictation"));
  })));
  body.append(row(t("Parakeet, on your computer"), t("The most accurate, offline, 25 languages. Downloaded once (about {0} MB).", { 0: number(status.models.downloadMb) }), modelsControl(ctx, () => ctx.navigate("dictation"))));
  return glowCard("#FB923C", body);
}
