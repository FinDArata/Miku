// What needs the user today (src/core/today.ts): the agents waiting, the next
// event, the open tasks from the three lists (deduped), the unread mail and
// notices — and the stores the deck's page key reads when they change.

import { test } from "node:test";
import assert from "node:assert/strict";
import { installFakeDom } from "./fakedom.mjs";

installFakeDom();

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => void store.set(k, String(v)),
  removeItem: (k) => void store.delete(k),
};

const { todayModel, nothingNeedsYou, needStateLabel } = await import("../src/core/today.ts");
const { setLanguage } = await import("../src/i18n/i18n.ts");
const { stepStarted, todosFrom } = await import("../src/core/agent-live.ts");
const calendar = await import("../src/core/calendar.ts");
const tasks = await import("../src/core/tasks.ts");
const notices = await import("../src/island/history.ts");
const gmail = await import("../src/core/gmail.ts");
const { DECK_PAGES, stepPage, deckPose, todayAllKey } = await import("../src/views/deck.ts");

const NOW = new Date(2026, 11, 2, 14, 25);
const DAY = "2026-12-02";

function agent(id, name, state, extra = {}) {
  return { id, name, color: "#39c5bb", state, isIntegration: false, stepIndex: 0, steps: [], source: "agent", ...extra };
}

function input(over = {}) {
  return {
    now: NOW,
    tasks: [],
    lastStepAt: () => undefined,
    manual: [],
    noteTodos: [],
    agentTodos: () => [],
    noticesUnread: 0,
    gmailUnread: 0,
    outlookUnread: 0,
    ...over,
  };
}

test("only an approval, a question or an error needs the user, oldest wait first", () => {
  const model = todayModel(input({
    tasks: [
      agent("a", "Claude Code", "approval"),
      agent("b", "Codex", "error"),
      agent("c", "Gemini", "question"),
      agent("d", "Cursor", "working"),
    ],
    lastStepAt: (id) => ({ a: 3000, b: 1000, c: 2000 })[id],
  }));
  assert.deepEqual(model.needsYou.map((n) => n.id), ["b", "c", "a"]);
  assert.equal(model.needsYou[0].state, "error");
  // Working agents are not "needs you".
  assert.ok(!model.needsYou.some((n) => n.id === "d"));
});

test("the wait starts when the state does, so a question without a step has an age", () => {
  const model = todayModel(input({
    tasks: [
      { ...agent("a", "Claude Code", "approval"), waitingSince: 5000 },
      { ...agent("b", "Codex", "question"), waitingSince: 1000 },
      { ...agent("c", "Gemini", "error"), waitingSince: 3000 },
    ],
    lastStepAt: () => 9000,
  }));
  assert.deepEqual(model.needsYou.map((n) => n.id), ["b", "c", "a"]);
  // The recorded wait wins over the last tool step.
  assert.equal(model.needsYou[0].since, 1000);
});

test("the next event is today's next timed one, with its countdown", () => {
  calendar.add({ date: DAY, time: "15:00", title: "Standup" });
  calendar.add({ date: DAY, time: "14:00", title: "Already begun" });
  const model = todayModel(input());
  assert.ok(model.next);
  assert.equal(model.next.title, "Standup");
  assert.equal(model.next.time, "15:00");
  assert.equal(model.next.minutes, 35);
});

test("open tasks come from all three lists, each text once, actable ones first", () => {
  tasks.add({ title: "Write the report", due: "2026-12-05" });
  const manual = tasks.list();
  stepStarted("codex", "TodoWrite · tasks", 5000);
  todosFrom("codex", { todos: [
    { content: "Write the report", status: "pending" },
    { content: "Run the tests", status: "in_progress" },
    { content: "Already done", status: "completed" },
  ] });

  const model = todayModel(input({
    tasks: [agent("codex", "Codex", "working")],
    manual,
    noteTodos: [
      { noteId: "n1", noteTitle: "Call", id: "t1", text: " write the REPORT ", due: null, owner: null },
      { noteId: "n1", noteTitle: "Call", id: "t2", text: "Send the deck", due: "2026-12-04", owner: null },
    ],
    agentTodos: (id) => (id === "codex" ? [
      { content: "Write the report", status: "pending" },
      { content: "Run the tests", status: "in_progress" },
      { content: "Already done", status: "completed" },
    ] : []),
  }));

  // The manual task wins the duplicate; the note's own to-do and the agent's
  // read-only one still add what the others do not; a completed one never shows.
  assert.deepEqual(model.tasks.map((x) => [x.kind, x.text.trim()]), [
    ["manual", "Write the report"],
    ["note", "Send the deck"],
    ["agent", "Run the tests"],
  ]);
});

test("unread mail and notices are carried through, and an empty day says so", () => {
  const quiet = todayModel(input({ noticesUnread: 2, gmailUnread: 3, outlookUnread: 4 }));
  assert.deepEqual(quiet.unread, { notices: 2, gmail: 3, outlook: 4 });
  assert.equal(nothingNeedsYou(quiet), false);
  // A day with no event and no task of its own: the quiet state.
  const empty = input({ now: new Date(2026, 11, 10, 9, 0) });
  assert.equal(nothingNeedsYou(todayModel(empty)), true);
});

test("the deck opens on Today, and Agents stays one step away", () => {
  assert.equal(DECK_PAGES[0], "today");
  assert.equal(stepPage("today", 1), "agents");
  assert.equal(stepPage("today", -1), DECK_PAGES[DECK_PAGES.length - 1], "the pager wraps");
  const facts = { pcLoad: "calm", playing: false, focus: "off", agentState: "idle", rainSoon: false, unread: false, notices: false, shelved: false, eventsToday: false, needsYou: false };
  assert.equal(deckPose("today", facts), "happy");
  assert.equal(deckPose("today", { ...facts, needsYou: true }), "approval", "an agent waiting shows on her face");
  assert.equal(deckPose("today", { ...facts, unread: true }), "wave");
});

test("every store the page key reads reports its changes", async () => {
  const before = {
    calendar: calendar.version(), notices: notices.version(), tasks: tasks.version(), gmail: gmail.version(),
  };
  calendar.add({ date: DAY, time: "16:00", title: "Another" });
  await notices.add({ kind: "chat", app: "line", color: "#000", label: "LINE", who: "Rin", text: "hello" });
  tasks.toggle(tasks.list()[0].id);
  gmail.apply({ today: 1, unread: 2, newest: [{ from: "a", subject: "b" }] });
  assert.ok(calendar.version() > before.calendar);
  assert.ok(notices.version() > before.notices);
  assert.ok(tasks.version() > before.tasks);
  assert.ok(gmail.version() > before.gmail);
});

test("a waiting agent with no tool step wears its state, not a blank line", () => {
  // A question or a stop (Notification, StopFailure) carries no tool label.
  assert.equal(needStateLabel("approval"), "Waiting for approval");
  assert.equal(needStateLabel("question"), "Waiting for an answer");
  assert.equal(needStateLabel("error"), "Stopped with an error");
  try {
    setLanguage("fr");
    assert.equal(needStateLabel("approval"), "En attente d'approbation");
  } finally {
    setLanguage("en");
  }
});

test("'+N more' moves the Today page key, so the cached page is rebuilt", () => {
  // The page cache rebuilds only when its key changes; the flag the button
  // sets has to be part of it, or the click would draw nothing.
  assert.notEqual(todayAllKey(false), todayAllKey(true));
  assert.match(todayAllKey(true), /1/);
});

test("all ten pages, Meeting included, are reachable with the arrows", () => {
  assert.equal(DECK_PAGES.length, 10);
  assert.ok(DECK_PAGES.includes("meeting"));
  let page = "today";
  const seen = new Set([page]);
  for (let i = 0; i < DECK_PAGES.length - 1; i++) {
    page = stepPage(page, 1);
    seen.add(page);
  }
  assert.deepEqual([...seen].sort(), [...DECK_PAGES].sort(), "every page is one arrow away in the cycle");
});
