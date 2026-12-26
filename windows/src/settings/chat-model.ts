// Settings → Chat: who answers, and with which model. Ask and the routines use
// this choice. Claude's own model has its row in the Claude section below.

import { Bridge, type ModelInfo } from "../core/bridge";
import { activeModel, pickModel, visibleProviders, withModel, type ProviderId } from "../core/providers";
import type { Settings } from "../core/state";
import { h, clear } from "../views/dom";
import { t } from "../i18n/i18n";

export function chatModelControl(current: () => Settings, save: (next: Settings) => Promise<void>) {
  const provider = h("select", { "aria-label": t("AI for Miku") }) as HTMLSelectElement;
  const model = h("select", { "aria-label": t("Model") }) as HTMLSelectElement;
  const feedback = h("div", { class: "hint", role: "status" });
  const element = h("div", {}, h("div", { class: "row" }, h("label", { text: t("AI for Miku") }), provider, model), feedback);
  let generation = 0;

  function showModels(models: ModelInfo[]) {
    clear(model);
    const saved = activeModel(current());
    const choices = new Map(models.map((m) => [m.id, m.label]));
    if (!choices.has(saved)) choices.set(saved, saved || t("Default"));
    for (const [id, label] of choices) model.append(h("option", { value: id, text: label }));
    model.value = saved;
  }

  async function store(next: Settings) {
    try { await save(next); }
    catch (err) { feedback.textContent = String(err).replace(/^Error:\s*/, ""); }
  }

  /** Redraws both lists from the settings and asks the provider for its models. */
  async function reload() {
    const request = ++generation;
    const settings = current();
    const offered = visibleProviders(settings);
    const active = offered.find((p) => p.id === settings.chatProvider) ?? offered[0];
    clear(provider);
    for (const p of offered) provider.append(h("option", { value: p.id, text: t(p.name) }));
    provider.value = active.id;
    model.hidden = active.id === "anthropic";
    feedback.textContent = "";
    if (model.hidden) return;
    showModels([]);
    feedback.textContent = t("Loading models…");
    let models: ModelInfo[];
    try {
      models = await Bridge.chatModels(active.id);
    } catch (err) {
      if (request === generation) feedback.textContent = String(err).replace(/^Error:\s*/, "");
      return;
    }
    if (request !== generation) return;
    feedback.textContent = "";
    // A subscription's tool has its own default model: an unlisted one stays.
    const keep = current().chatSubscriptions?.[active.id]
      ? null
      : pickModel(active, models.map((m) => m.id), activeModel(current()));
    if (keep && keep !== activeModel(current())) await store(withModel(current(), active.id, keep));
    if (request === generation) showModels(models);
  }

  provider.addEventListener("change", async () => {
    await store({ ...current(), chatProvider: provider.value as ProviderId });
    await reload();
  });
  model.addEventListener("change", () => {
    void store(withModel(current(), current().chatProvider, model.value));
  });
  void reload();
  return { element, reload };
}
