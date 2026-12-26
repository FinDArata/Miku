// Miku Ingat: what Miku keeps for the user.
//
// Three things on one page:
//  - the facts the user asked her to remember ("ingat ini"), editable and
//    forgettable;
//  - the journal: one local day of memory — notes, mail, meetings, agent
//    turns — drawn as a timeline;
//  - the semantic half of search: the local embedding model and how much of
//    the index it has built.

import { h, clear } from "../../views/dom";
import { t } from "../../i18n/i18n";
import { Bridge, type EmbedReport, type JournalDay, type MemoryHit, type SemanticStatus } from "../../core/bridge";
import { State } from "../../core/state";
import type { HubContext } from "../shell";
import { button, iconButton } from "../ui";
import { memorySourceLabel } from "../../core/source-labels";

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** A Date as a local "YYYY-MM-DD". */
export function localDayString(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The "YYYY-MM-DD" before or after a day string (local calendar, no UTC drift). */
export function shiftDay(day: string, delta: number): string {
  const [y, m, d] = day.split("-").map(Number);
  const date = new Date(y, (m ?? 1) - 1, d + delta);
  return localDayString(date);
}

const lang = () => document.documentElement.lang || undefined;

function timeOf(ms: number): string {
  return new Date(ms).toLocaleTimeString(lang(), { hour: "2-digit", minute: "2-digit" });
}

function dayTitle(day: string): string {
  const today = localDayString(new Date());
  if (day === today) return t("Today");
  if (day === shiftDay(today, -1)) return t("Yesterday");
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y, (m ?? 1) - 1, d).toLocaleDateString(lang(), {
    weekday: "long",
    day: "numeric",
    month: "long",
  });
}

export async function rememberPage(page: HTMLElement, ctx: HubContext) {
  /** "Error: disk penuh" reads better as "disk penuh". */
  const errorText = (err: unknown): string => String(err).replace(/^Error:\s*/, "");

  // ── State ──────────────────────────────────────────────────────────────
  let facts: MemoryHit[] = [];
  let factsError = "";
  let newFact = "";
  let editingId: string | null = null;
  let editText = "";

  let day = localDayString(new Date());
  let journal: JournalDay | null = null;
  let journalError = "";
  let journalReq = 0;

  let semantic: SemanticStatus | null = null;
  let semanticError = "";
  let modelDraft = State.settings.memoryEmbedModel ?? "";
  let embedNote = "";
  let embedBusy = false;

  // ── Layout ─────────────────────────────────────────────────────────────
  page.append(
    ctx.hero(
      "remember",
      t("Remember"),
      t("What Miku keeps for you, and what happened today."),
      [],
      true,
    ),
  );

  const factsBody = h("div", { class: "remember-facts" });
  const factsCard = h(
    "section",
    { class: "hub-card remember-card" },
    h("div", { class: "hub-group", text: t("What Miku remembers") }),
    h("div", { class: "hub-note", text: t("Facts you asked Miku to keep. Routines use them when they ask Miku.") }),
    factsBody,
  );

  const journalBody = h("div", { class: "remember-journal" });
  const journalCard = h(
    "section",
    { class: "hub-card remember-card" },
    h("div", { class: "hub-group", text: t("Journal") }),
    h("div", { class: "hub-note", text: t("A day in your memory: notes, mail, meetings, agent turns.") }),
    journalBody,
  );

  const semanticBody = h("div", { class: "remember-semantic" });
  const semanticCard = h(
    "section",
    { class: "hub-card remember-card" },
    h("div", { class: "hub-group", text: t("Search with meaning") }),
    h(
      "div",
      { class: "hub-note", text: t("Name a local embedding model (Ollama or LM Studio) and Miku compares meaning, not only words. Nothing leaves this computer.") },
    ),
    semanticBody,
  );

  page.append(factsCard, journalCard, semanticCard);

  // ── Remembered facts ───────────────────────────────────────────────────
  async function loadFacts() {
    try {
      facts = (await Bridge.memoryRemembered()) ?? [];
      factsError = "";
    } catch (err) {
      factsError = errorText(err);
    }
    drawFacts();
  }

  function addFact() {
    const text = newFact.trim();
    if (text === "") return;
    factsError = "";
    newFact = "";
    void Bridge.memoryRemember(text)
      .then(() => loadFacts())
      .catch((err) => {
        // Give the words back so the user can try again.
        if (newFact === "") newFact = text;
        factsError = errorText(err);
        drawFacts();
      });
  }

  function saveEdit() {
    if (!editingId) return;
    const id = editingId;
    const text = editText.trim();
    if (text === "") {
      factsError = t("Type the fact to keep.");
      drawFacts();
      return;
    }
    factsError = "";
    editingId = null;
    editText = "";
    void Bridge.memoryRememberUpdate(id, text)
      .then(() => loadFacts())
      .catch((err) => {
        // Reopen the editor with the words, so nothing typed is lost.
        editingId = id;
        editText = text;
        factsError = errorText(err);
        drawFacts();
      });
  }

  function forgetFact(id: string) {
    if (!window.confirm(t("Forget this?"))) return;
    void Bridge.memoryForget(id)
      .then(() => loadFacts())
      .catch((err) => {
        factsError = errorText(err);
        drawFacts();
      });
  }

  function drawFacts() {
    clear(factsBody);
    const input = h("input", {
      class: "hub-input remember-add-input",
      type: "text",
      placeholder: t("What should Miku remember?"),
      value: newFact,
    }) as HTMLInputElement;
    input.addEventListener("input", () => {
      newFact = input.value;
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        addFact();
      }
    });
    factsBody.append(
      h(
        "div",
        { class: "remember-add" },
        input,
        button(t("Remember"), addFact, "primary"),
      ),
    );
    if (factsError) factsBody.append(h("div", { class: "hub-warn", text: factsError }));
    if (facts.length === 0) {
      factsBody.append(h("div", { class: "hub-note remember-empty", text: t("Nothing remembered yet.") }));
      return;
    }
    for (const fact of facts) {
      if (editingId === fact.id) {
        const area = h("textarea", { class: "hub-textarea remember-edit", rows: "3", value: editText }) as HTMLTextAreaElement;
        area.value = editText;
        area.addEventListener("input", () => {
          editText = area.value;
        });
        factsBody.append(
          h(
            "div",
            { class: "remember-item editing" },
            area,
            h(
              "div",
              { class: "remember-item-actions" },
              button(t("Save"), saveEdit, "primary"),
              button(t("Cancel"), () => {
                editingId = null;
                editText = "";
                drawFacts();
              }),
            ),
          ),
        );
        continue;
      }
      factsBody.append(
        h(
          "div",
          { class: "remember-item" },
          h("div", { class: "remember-item-text", text: fact.snippet }),
          h(
            "div",
            { class: "remember-item-meta" },
            h("span", { class: "remember-when", text: timeOf(fact.at) }),
            iconButton("pencil", t("Edit"), () => {
              editingId = fact.id;
              editText = fact.snippet;
              drawFacts();
            }),
            iconButton("trash", t("Delete"), () => forgetFact(fact.id)),
          ),
        ),
      );
    }
  }

  // ── Journal ────────────────────────────────────────────────────────────
  async function loadJournal() {
    const want = day;
    const token = ++journalReq;
    try {
      const result = await Bridge.memoryJournal(want);
      // A slower answer for an older day must not overwrite the day on screen.
      if (token !== journalReq) return;
      journal = result;
      journalError = "";
    } catch (err) {
      if (token !== journalReq) return;
      journal = null;
      journalError = errorText(err);
    }
    drawJournal();
  }

  function drawJournal() {
    clear(journalBody);
    const title = dayTitle(day);
    journalBody.append(
      h(
        "div",
        { class: "remember-day-nav" },
        button(`‹  ${t("Back")}`, () => {
          day = shiftDay(day, -1);
          void loadJournal();
        }),
        h("span", { class: "remember-day-title", text: title }),
        button(`${t("Next")}  ›`, () => {
          day = shiftDay(day, 1);
          void loadJournal();
        }),
        button(t("Today"), () => {
          day = localDayString(new Date());
          void loadJournal();
        }),
      ),
    );
    if (journalError) {
      journalBody.append(h("div", { class: "hub-warn", text: journalError }));
      return;
    }
    if (!journal) {
      journalBody.append(h("div", { class: "hub-note", text: t("Loading…") }));
      return;
    }
    if (journal.docs.length === 0) {
      journalBody.append(h("div", { class: "hub-note remember-empty", text: t("Nothing on this day.") }));
      return;
    }
    const chips = h("div", { class: "hub-chips remember-sources" });
    for (const group of journal.sources) {
      chips.append(
        h("span", { class: "hub-chip", text: `${memorySourceLabel(group.source)} · ${group.count}` }),
      );
    }
    journalBody.append(chips);
    for (const doc of journal.docs) {
      journalBody.append(
        h(
          "div",
          { class: "remember-doc" },
          h(
            "div",
            { class: "remember-doc-head" },
            h("span", { class: "remember-doc-time", text: timeOf(doc.at) }),
            h("span", { class: "memory-badge", text: memorySourceLabel(doc.source) }),
          ),
          h("div", { class: "remember-doc-title", text: doc.title || doc.body.slice(0, 80) }),
          doc.body && doc.body !== doc.title
            ? h("div", { class: "remember-doc-body", text: doc.body })
            : null,
        ),
      );
    }
  }

  // ── Semantic index ─────────────────────────────────────────────────────
  async function loadSemantic() {
    try {
      semantic = await Bridge.memorySemanticStatus();
      semanticError = "";
    } catch (err) {
      semantic = null;
      semanticError = String(err);
    }
    drawSemantic();
  }

  function saveModel() {
    const value = modelDraft.trim();
    if (value === (State.settings.memoryEmbedModel ?? "")) return;
    const settings = { ...State.settings, memoryEmbedModel: value };
    void Bridge.saveSettings(settings)
      .then(() => {
        // Only a save that really happened changes what the rest of the app sees.
        State.settings = settings;
        modelDraft = value;
        semanticError = "";
        embedNote = "";
        return loadSemantic();
      })
      .catch((err) => {
        semanticError = errorText(err);
        drawSemantic();
      });
  }

  async function indexNow() {
    if (embedBusy) return;
    embedBusy = true;
    semanticError = "";
    embedNote = "";
    drawSemantic();
    let report: EmbedReport | null = null;
    try {
      // Keep going until the pending list is empty: a click indexes everything,
      // not just one batch of 64. `indexed === 0` guards a server that is
      // answering but producing nothing.
      for (let round = 0; round < 1000; round++) {
        const got = await Bridge.memoryEmbedPending(64);
        report = got;
        if (got.error || got.pending === 0 || got.indexed === 0) break;
        embedNote = t("Indexed {0} of {1} documents.", { 0: got.indexedTotal, 1: got.total });
        drawSemantic();
      }
    } catch (err) {
      semanticError = errorText(err);
    }
    if (report) {
      embedNote = report.error
        ? report.error
        : t("Indexed {0} of {1} documents.", { 0: report.indexedTotal, 1: report.total });
    }
    embedBusy = false;
    await loadSemantic();
  }

  function clearIndex() {
    if (embedBusy) return;
    embedBusy = true;
    semanticError = "";
    embedNote = "";
    drawSemantic();
    void Bridge.memoryEmbedClear()
      .then(() => {
        embedBusy = false;
        return loadSemantic();
      })
      .catch((err) => {
        embedBusy = false;
        semanticError = errorText(err);
        drawSemantic();
      });
  }

  function drawSemantic() {
    clear(semanticBody);
    const modelInput = h("input", {
      class: "hub-input remember-model-input",
      type: "text",
      placeholder: t("Embedding model"),
      value: modelDraft,
    }) as HTMLInputElement;
    modelInput.addEventListener("input", () => {
      modelDraft = modelInput.value;
    });
    modelInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        saveModel();
      }
    });
    semanticBody.append(
      h(
        "div",
        { class: "remember-model-row" },
        modelInput,
        button(t("Save"), saveModel),
      ),
    );
    if (semanticError) semanticBody.append(h("div", { class: "hub-warn", text: semanticError }));
    if (semantic) {
      const status = semantic.enabled
        ? t("Indexed {0} of {1} documents.", { 0: semantic.indexed, 1: semantic.total })
        : t("Semantic search is off.");
      semanticBody.append(h("div", { class: "hub-note remember-semantic-status", text: status }));
    }
    const indexBtn = button(embedBusy ? t("Loading…") : t("Index now"), () => void indexNow());
    if (indexBtn instanceof HTMLButtonElement) {
      // Without a model there is nothing to index with, and a running pass
      // must not be started twice.
      indexBtn.disabled = embedBusy || !semantic?.enabled;
    }
    const clearBtn =
      semantic && semantic.indexed > 0 ? button(t("Clear index"), clearIndex) : null;
    if (clearBtn instanceof HTMLButtonElement) clearBtn.disabled = embedBusy;
    semanticBody.append(h("div", { class: "remember-model-row" }, indexBtn, clearBtn));
    if (embedNote) semanticBody.append(h("div", { class: "hub-note remember-embed-note", text: embedNote }));
  }

  // ── Go ────────────────────────────────────────────────────────────────
  drawFacts();
  drawJournal();
  drawSemantic();
  await Promise.all([loadFacts(), loadJournal(), loadSemantic()]);
}
