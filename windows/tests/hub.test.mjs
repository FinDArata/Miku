// The Miku window: the menu's bubbles, where page ids and settings anchors
// land, and that every page and part of Settings paints something.
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { installFakeDom } from "./fakedom.mjs";
import { emit, sent } from "./tauri.mjs";

// The shell imports its stylesheet; layout is checked in the browser.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith(".css")) {
      return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    // The canvas helper has a parameter property beyond Node's type stripping.
    if (url.endsWith("/hub/hero.ts")) {
      const { outputText } = ts.transpileModule(readFileSync(fileURLToPath(url), "utf8"), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      });
      return { format: "module", source: outputText, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const dom = installFakeDom();
// Keep canvas animation asleep: these tests exercise the shell's DOM only.
document.visibilityState = "hidden";
document.addEventListener = () => {};
document.documentElement = { dataset: {} };
window.addEventListener = () => {};

const { h } = await import("../src/views/dom.ts");
const { setLanguage, t } = await import("../src/i18n/i18n.ts");
const { startHub } = await import("../src/hub/shell.ts");
const { bubbleSpots, nextRoutine } = await import("../src/hub/menu.ts");
const { ANCHOR_PART, SECTIONS, SETTINGS_PARTS, pageTitle, resolve, sectionsFor } = await import("../src/hub/nav.ts");
const { SETTINGS_ENTRIES } = await import("../src/hub/search.ts");
const settle = () => new Promise((done) => setTimeout(done, 0));

beforeEach(() => setLanguage("en"));

test("eight bubbles, seven where there is no Outlook", () => {
  assert.equal(SECTIONS.length, 8);
  assert.deepEqual(sectionsFor("linux").map((s) => s.id), SECTIONS.map((s) => s.id).filter((id) => id !== "mail"));
});

test("the bubbles sit at equal steps along the arc, apart and inside the window", () => {
  for (const [w, height] of [[1100, 720], [820, 560]]) {
    const { size, spots } = bubbleSpots(w, height, 8);
    const gaps = spots.slice(1).map((p, i) => Math.hypot(p[0] - spots[i][0], p[1] - spots[i][1]));
    assert.ok(Math.min(...gaps) / Math.max(...gaps) > 0.9, `gaps ${gaps.map((g) => g.toFixed(1))}`);
    assert.ok(Math.min(...gaps) > size, "no two discs overlap");
    for (const [x, y] of spots) assert.ok(x >= 0 && y >= 0 && x + size <= w && y + size <= height);
  }
});

test("old page ids and settings anchors land where the setting lives now", () => {
  const at = (target, anchor) => {
    const to = resolve(target, anchor);
    return typeof to === "string" || !to ? to : [to.page, to.part];
  };
  assert.equal(at("home"), "menu");
  assert.equal(at("nonsense"), null);
  assert.deepEqual(at("dictionary"), ["words", null]);
  assert.deepEqual(at("snippets"), ["words", null]);
  assert.deepEqual(at("insights"), ["insights", null]);
  assert.deepEqual(at("mail"), ["mail", null]);
  assert.equal(resolve("mailVIP").anchor, "mail.vip");
  assert.deepEqual(at("general"), ["settings", "general"]);
  assert.deepEqual(at("general", "general.lyrics"), ["settings", "lyrics"]);
  assert.deepEqual(at("general.gmail"), ["settings", "ai"]);
  assert.deepEqual(at("chat"), ["settings", "ai"]);
  assert.deepEqual(at("settingsView"), ["settings", "dictation"]);
  assert.deepEqual(at("flowsettings"), ["settings", "dictation"]);
  assert.deepEqual(at("settingsView", "flow.privacy"), ["settings", "privacy"]);
  assert.deepEqual(at("islandSettings"), ["settings", "island"]);
  assert.deepEqual(at("notch", "notch.all"), ["settings", "island"]);
  assert.deepEqual(at("shortcuts"), ["settings", "shortcuts"]);
  for (const entry of SETTINGS_ENTRIES) {
    const to = resolve(entry.page, entry.id);
    assert.ok(to && to !== "menu", `${entry.id} lands nowhere`);
    if (to.page === "settings") assert.ok(ANCHOR_PART[entry.id], `${entry.id} names no part`);
  }
  assert.equal(pageTitle("settings", "general.lyrics"), "Settings › Lyrics");
  assert.equal(pageTitle("words"), "Dictation › Words");
});

test("the next routine is the soonest one still to come", () => {
  const routine = (at, days = [], enabled = true) => ({ enabled, trigger: { kind: "schedule", at, days } });
  const monday10 = new Date(2026, 11, 28, 10, 0);
  assert.equal(nextRoutine([], monday10), null);
  assert.equal(nextRoutine([routine("09:00"), routine("17:30")], monday10), "17:30");
  assert.equal(nextRoutine([routine("09:00")], monday10), "09:00", "tomorrow");
  assert.equal(nextRoutine([routine("11:00", [2]), routine("12:00", [1]), routine("10:30", [], false)], monday10), "12:00");
});

async function openHub(drawn = []) {
  const root = dom.root();
  const ids = SECTIONS.flatMap((s) => (s.tabs ? s.tabs.map((tab) => tab.id) : [s.id]));
  const hub = await startHub(root, {
    version: "test",
    flowPages: Object.fromEntries(ids.filter((id) => !["agents", "pills", "settings"].includes(id)).map((id) => [id, (container) => {
      container.append(h("div", { text: `body:${id}` }));
    }])),
    renderNotch: async (view, container) => {
      drawn.push(view);
      container.append(h("div", { text: `island:${view}` }));
    },
  });
  // The fake DOM keeps no input value: the settings search field starts empty.
  for (const input of root.find(".hub-search-input")) input.value = "";
  return { root, hub };
}

test("the window opens on the menu, and a bubble opens its page", async () => {
  const { root, hub } = await openHub();
  assert.equal(hub.current(), "home");
  assert.equal(root.find(".hub-page").length, 0);
  const bubbles = root.find(".mb");
  assert.deepEqual(bubbles.map((b) => b.textContent), sectionsFor(navigator.userAgent.includes("Windows") ? "windows" : "linux").map((s) => s.title()));
  bubbles[0].fire("click");
  await settle();
  assert.equal(hub.current(), "dictation");
  assert.deepEqual(root.find(".hub-tab").map((tab) => tab.textContent), ["Dictation", "Words", "Styles", "OK Miku", "Statistics"]);
  emit("flow-prefs", { enabled: true, key: "right_ctrl" });
  emit("speech-models", { parakeet: { state: "ready" } });
  assert.match(root.find(".mb-line")[0].textContent, /^Ready · hold /);
  assert.deepEqual(sent("flow_set_prefs"), []);
  setLanguage("fr");
  hub.redraw();
  await settle();
  assert.equal(hub.current(), "dictation");
  assert.equal(root.find(".mb")[0].textContent, t("Dictation"));
});

test("every page and part of Settings a hub-page event names paints a body", async () => {
  const drawn = [];
  const { root } = await openHub(drawn);
  const ids = SECTIONS.filter((s) => s.id !== "mail" || navigator.userAgent.includes("Windows"))
    .flatMap((s) => (s.tabs ? s.tabs.map((tab) => tab.id) : [s.id]));
  for (const id of [...ids, "general", "chat", "shortcuts", "settingsView", "islandSettings", "dictionary"]) {
    emit("hub-page", id);
    await settle();
    const page = root.find(".hub-page").at(-1);
    assert.match(page.textContent, /body:|island:/, `page "${id}" drew no body`);
  }
  for (const p of SETTINGS_PARTS) {
    const button = root.find(".mb-set").at(-1) ?? (emit("hub-page", "settings"), await settle(), root.find(".mb-set").at(-1));
    button.find("BUTTON").find((b) => b.textContent === p.title()).fire("click");
    await settle();
    assert.equal(drawn.at(-1), p.id);
  }
});
