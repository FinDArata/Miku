// The Pita Kabar (src/island/notices.ts): nothing but a click answers a
// permission, news leaves after ten seconds unless held, a long command is
// locked until all of it was opened.
import { test, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { installFakeDom } from "./fakedom.mjs";
import { sent } from "./tauri.mjs";

installFakeDom();
globalThis.requestAnimationFrame = () => 1;
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
// The fake DOM lays nothing out: the height of a command box is what a test says.
let box = { client: 40, scroll: 40 };
const proto = Object.getPrototypeOf(document.createElement("div"));
Object.defineProperty(proto, "clientHeight", { get: () => box.client, configurable: true });
Object.defineProperty(proto, "scrollHeight", { get: () => box.scroll, set() {}, configurable: true });
let clock = 1000;
performance.now = () => clock;

const { Notices } = await import("../src/island/notices.ts");
const { State } = await import("../src/core/state.ts");
const { WhatsApp } = await import("../src/core/whatsapp.ts");

let calls;
let notices;
const pass = (ms) => {
  clock += ms;
  mock.timers.tick(ms);
};
const req = (requestId, command = "Bash · npm test") => ({ requestId, sessionId: "s", pillId: "p", tool: "Bash", command });
const ask = (r) => {
  State.pendingApproval = r;
  notices.request(r, false);
};
const button = (text) => notices.noticeEl.querySelectorAll(".nt-btn").find((b) => b.textContent === text);
const title = () => notices.noticeEl.querySelector(".nt-name")?.textContent;
const toast = (name) => notices.pcNotification({ app: "x", name, title: name, body: "b" });

beforeEach(() => {
  mock.timers.reset();
  mock.timers.enable({ apis: ["setTimeout"] });
  box = { client: 40, scroll: 40 };
  State.mode = "hidden";
  State.pendingApproval = null;
  State.approvalQueue = [];
  State.ritual = null;
  calls = [];
  notices = new Notices({
    openApproval: () => calls.push("open"),
    openAgents: () => {},
    openCalendar: () => {},
    relayout: () => {},
    request: {
      decide: (d) => calls.push(d),
      rememberApproval: () => calls.push("always"),
      answer: () => calls.push("answer"),
      answerInTerminal: () => calls.push("terminal"),
      openTerminal: () => {},
    },
  });
});

test("time, closing and other news never answer a permission", async () => {
  ask(req("r1"));
  pass(600_000);
  await toast("Player");
  notices.noticeEl.fire("click");
  notices.noticeEl.fire("contextmenu");
  assert.equal(notices.requestOnCard, "r1");
  notices.close();
  pass(600_000);
  assert.deepEqual(calls, []);
  assert.ok(notices.flagOn, "still waiting, so still flagged");
});

test("a button counts only after a moment, and only for the request it was drawn for", () => {
  ask(req("r1"));
  const allow = button("Allow");
  allow.fire("click");
  assert.deepEqual(calls, []);
  pass(700);
  State.pendingApproval = req("r2");
  allow.fire("click");
  assert.deepEqual(calls, [], "r1's button must not answer r2");
  notices.request(State.pendingApproval, false);
  button("Allow").fire("click");
  assert.deepEqual(calls, [], "r2 has its own guard");
  pass(700);
  button("Allow").fire("click");
  assert.deepEqual(calls, ["allow"]);
});

test("Later closes it, leaves a flag, and the flag only opens it again", () => {
  ask(req("r1"));
  pass(700);
  button("Later").fire("click");
  assert.equal(notices.noticeOn, false);
  assert.ok(notices.flagOn);
  pass(600_000);
  notices.flagEl.fire("click");
  assert.deepEqual(calls, ["open"]);
});

test("a command that does not fit locks Allow and Always until all of it is opened", () => {
  box = { client: 60, scroll: 300 };
  ask(req("r1"));
  pass(700);
  assert.equal(button("Allow").disabled, true);
  assert.equal(button("Always").disabled, true);
  button("Allow").fire("click");
  button("Always").fire("click");
  assert.deepEqual(calls, []);
  button("See all").fire("click");
  button("Allow").fire("click");
  assert.deepEqual(calls, ["allow"]);

  ask(req("r2"));
  assert.equal(button("Allow").disabled, true, "opening r1 unlocked nothing else");
  pass(700);
  button("Deny").fire("click");
  assert.deepEqual(calls, ["allow", "deny"]);
});

test("a command box that was never laid out stays locked", () => {
  box = { client: 0, scroll: 0 };
  ask(req("r1"));
  assert.equal(button("Allow").disabled, true);
});

test("news goes after ten seconds; a pointer on it holds it and starts them over", async () => {
  await toast("Player");
  pass(9_999);
  assert.ok(notices.noticeOn);
  notices.noticeEl.fire("mouseenter");
  pass(60_000);
  assert.ok(notices.noticeOn);
  notices.noticeEl.fire("mouseleave");
  pass(9_999);
  assert.ok(notices.noticeOn);
  pass(1);
  assert.equal(notices.noticeOn, false);
});

test("news waits its turn, and a request goes first", async () => {
  await toast("First");
  await toast("Second");
  assert.equal(title(), "First");
  pass(4_000);
  ask(req("r1"));
  assert.equal(notices.requestOnCard, "r1");
  pass(600_000);
  assert.equal(notices.requestOnCard, "r1");
  State.pendingApproval = null;
  notices.request(null, false);
  assert.equal(title(), "First", "the news it pushed aside comes back");
  pass(10_000);
  assert.equal(title(), "Second");
  pass(10_000);
  assert.equal(notices.noticeOn, false);
  assert.deepEqual(calls, []);
});

test("a reply being written holds the message, and only Send or Enter sends it", () => {
  WhatsApp.view.conversations = [{ id: "c1", name: "Rin", unread: 1, lastActivity: 1, messages: [], isGroup: false }];
  notices.whatsapp();
  button("Reply").fire("click");
  const input = notices.noticeEl.querySelector(".nt-input");
  input.value = "on my way";
  input.fire("input");
  pass(600_000);
  assert.ok(notices.noticeOn, "a draft is never thrown away");
  assert.equal(sent("whatsapp_send").length, 0);
  input.value = "";
  input.fire("input");
  pass(10_000);
  assert.equal(notices.noticeOn, false);
  WhatsApp.view.conversations = [];
});

test("Miku's own switch stills the ribbon; Windows' animation setting does not", async () => {
  await toast("Player");
  assert.ok(!notices.noticeEl.classList.contains("still"));
  notices.close();
  State.settings.mikuMoves = false;
  await toast("Player");
  assert.ok(notices.noticeEl.classList.contains("still"));
  State.settings.mikuMoves = true;
});
