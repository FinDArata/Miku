// Rutinitas Miku: a routine is "when this happens, do that". The pieces that
// decide whether one is valid, what a firing becomes and what its action does
// are pure, so they are driven here with fake capabilities.

import { test } from "node:test";
import assert from "node:assert/strict";

const {
  ROUTINE_EVENTS,
  ROUTINE_PAGES,
  askNoticeBody,
  blankRoutine,
  fireFor,
  isSafeUrl,
  localDateOf,
  localTimeOf,
  newRoutineId,
  parseClock,
  renderTemplate,
  runRoutine,
  sortRoutines,
  validateRoutine,
} = await import("../src/core/routines.ts");

const routine = (over = {}) => ({
  id: "r1",
  name: "Pagi",
  enabled: true,
  trigger: { kind: "schedule", at: "09:00", days: [] },
  action: { kind: "remember", text: "Minum kopi" },
  ...over,
});

const deps = () => {
  const log = [];
  return {
    log,
    remember: async (text, title) => log.push(["remember", text, title]),
    notify: (notice) => log.push(["notify", notice.title, notice.body]),
    ask: async (prompt) => {
      log.push(["ask", prompt]);
      return { status: "ok", text: "  Jawabannya  ", error: null };
    },
    openUrl: (url) => log.push(["openUrl", url]),
    openPage: (page) => log.push(["openPage", page]),
  };
};

test("a clock time is HH:MM, 24-hour, nothing else", () => {
  assert.deepEqual(parseClock("09:30"), { hour: 9, minute: 30 });
  assert.deepEqual(parseClock(" 23:59 "), { hour: 23, minute: 59 });
  assert.deepEqual(parseClock("00:00"), { hour: 0, minute: 0 });
  assert.equal(parseClock("24:00"), null);
  assert.equal(parseClock("9:30"), null);
  assert.equal(parseClock("09:60"), null);
  assert.equal(parseClock("pagi"), null);
});

test("only http(s) links are allowed; the opener in this app launches nothing else", () => {
  assert.equal(isSafeUrl("https://example.com/a"), true);
  assert.equal(isSafeUrl("http://localhost:3000"), true);
  assert.equal(isSafeUrl("mailto:me@example.com"), false);
  assert.equal(isSafeUrl("javascript:alert(1)"), false);
  assert.equal(isSafeUrl("file:///C:/secret.txt"), false);
  assert.equal(isSafeUrl("https://"), false);
});

test("each broken part of a routine gets its own problem", () => {
  assert.equal(validateRoutine(routine()), null);
  assert.equal(validateRoutine(routine({ name: "  " })), "name");
  assert.equal(validateRoutine(routine({ trigger: { kind: "schedule", at: "25:00", days: [] } })), "time");
  assert.equal(validateRoutine(routine({ trigger: { kind: "schedule", at: "09:00", days: [7] } })), "days");
  assert.equal(validateRoutine(routine({ trigger: { kind: "event", event: "tidak-ada" } })), "event");
  assert.equal(validateRoutine(routine({ action: { kind: "remember", text: " " } })), "text");
  assert.equal(validateRoutine(routine({ action: { kind: "ask", prompt: "" } })), "text");
  assert.equal(validateRoutine(routine({ action: { kind: "notify", title: "", body: "x" } })), "title");
  assert.equal(validateRoutine(routine({ action: { kind: "notify", title: "x", body: "" } })), null);
  assert.equal(validateRoutine(routine({ action: { kind: "openUrl", url: "javascript:1" } })), "url");
  assert.equal(validateRoutine(routine({ action: { kind: "openUrl", url: "https://miku.app" } })), null);
  assert.equal(validateRoutine(routine({ action: { kind: "openPage", page: "remember" } })), null);
  assert.equal(validateRoutine(routine({ action: { kind: "openPage", page: "nowhere" } })), "page");
});

test("the events and pages a routine may name are the ones Rust knows", () => {
  assert.deepEqual([...ROUTINE_EVENTS], ["agent-done"]);
  assert.deepEqual([...ROUTINE_PAGES], ["home", "notes", "remember", "routines", "chat", "settingsView"]);
});

test("a new routine starts enabled at 09:00, daily, and its id is fresh", () => {
  const a = blankRoutine(1_700_000_000_000);
  const b = blankRoutine(1_700_000_000_000);
  assert.notEqual(a.id, b.id);
  assert.equal(a.enabled, true);
  assert.deepEqual(a.trigger, { kind: "schedule", at: "09:00", days: [] });
  assert.equal(newRoutineId(5).startsWith("r-5-"), true);
});

test("a firing carries local date and time and fills the action's placeholders", () => {
  const now = new Date(2026, 11, 16, 7, 5);
  assert.equal(localDateOf(now), "2026-12-16");
  assert.equal(localTimeOf(now), "07:05");
  const fire = fireFor(routine(), "schedule", now);
  assert.equal(fire.date, "2026-12-16");
  assert.equal(fire.time, "07:05");
  assert.equal(fire.reason, "schedule");
  assert.equal(
    renderTemplate("Catatan {date} {time}: {event} {unknown} {name}", { date: "D", time: "T", reason: "E" }),
    "Catatan D T: E {unknown} {name}",
  );
});

test("a remember routine calls remember with the rendered text and the routine's name", async () => {
  const d = deps();
  await runRoutine(
    fireFor(routine({ action: { kind: "remember", text: "Hari {date}: {event}" } }), "agent-done"),
    d,
  );
  assert.deepEqual(d.log, [["remember", `Hari ${localDateOf(new Date())}: agent-done`, "Pagi"]]);
});

test("a switched-off routine stays quiet for the clock and for events", async () => {
  const d = deps();
  await runRoutine(fireFor(routine({ enabled: false }), "schedule"), d);
  await runRoutine(fireFor(routine({ enabled: false }), "agent-done"), d);
  assert.deepEqual(d.log, []);
});

test("Run now and the command bar still run a switched-off routine", async () => {
  const now = deps();
  await runRoutine(fireFor(routine({ enabled: false }), "manual"), now);
  assert.deepEqual(now.log, [["remember", "Minum kopi", "Pagi"]]);

  const cmd = deps();
  await runRoutine(fireFor(routine({ enabled: false }), "command"), cmd);
  assert.deepEqual(cmd.log, [["remember", "Minum kopi", "Pagi"]]);
});

test("a notify routine shows its title and body with the placeholders filled", async () => {
  const d = deps();
  const fire = { routine: routine({ action: { kind: "notify", title: "Halo {time}", body: "Tanggal {date}" } }), reason: "schedule", date: "2026-12-16", time: "09:00" };
  await runRoutine(fire, d);
  assert.deepEqual(d.log, [["notify", "Halo 09:00", "Tanggal 2026-12-16"]]);
});

test("an ask routine asks, then shows the answer as a notice", async () => {
  const d = deps();
  await runRoutine(
    fireFor(routine({ action: { kind: "ask", prompt: "Ringkas {date} ({event})" } }), "agent-done"),
    d,
  );
  assert.equal(d.log[0][0], "ask");
  assert.equal(d.log[0][1], `Ringkas ${localDateOf(new Date())} (agent-done)`);
  assert.equal(d.log[1][0], "notify");
  assert.equal(d.log[1][1], "Pagi");
  assert.equal(d.log[1][2], "Jawabannya");
});

test("an Ask that fails or has no text still says so in the notice, in its own language", async () => {
  const d = deps();
  d.ask = async () => ({ status: "error", text: null, error: "model mati" });
  await runRoutine(fireFor(routine({ action: { kind: "ask", prompt: "Halo" } })), d);
  assert.equal(d.log[0][2], "model mati");

  const empty = deps();
  empty.ask = async () => ({ status: "ok", text: "   ", error: null });
  await runRoutine(
    fireFor(routine({ action: { kind: "ask", prompt: "Halo" } })),
    empty,
    (key) => `<${key}>`,
  );
  assert.equal(empty.log[0][2], "<Miku could not answer that.>");

  const thrown = deps();
  thrown.ask = async () => {
    throw new Error("putus");
  };
  await runRoutine(fireFor(routine({ action: { kind: "ask", prompt: "Halo" } })), thrown);
  assert.equal(thrown.log[0][0], "notify");
});

test("ask answers are cut at the head of a long answer", () => {
  const long = "a".repeat(1000);
  assert.equal(askNoticeBody({ status: "ok", text: long, error: null }, "x").length, 600);
  assert.equal(askNoticeBody({ status: "ok", text: "  ya  ", error: null }, "x"), "ya");
  assert.equal(askNoticeBody({ status: "error", text: null, error: null }, "gagal"), "gagal");
});

test("openUrl and openPage pass the rendezvous on, and a failing capability never throws", async () => {
  const d = deps();
  await runRoutine(fireFor(routine({ action: { kind: "openUrl", url: "https://example.com/{date}" } }), "manual"), d);
  assert.deepEqual(d.log[0], ["openUrl", `https://example.com/${localDateOf(new Date())}`]);
  await runRoutine(fireFor(routine({ action: { kind: "openPage", page: "remember" } })), d);
  assert.deepEqual(d.log[1], ["openPage", "remember"]);

  // A hand-edited routine with a bad link does nothing rather than reaching the opener.
  await runRoutine(fireFor(routine({ action: { kind: "openUrl", url: "javascript:alert(1)" } }), "manual"), d);
  assert.equal(d.log.length, 2);

  const broken = deps();
  broken.remember = async () => {
    throw new Error("disk penuh");
  };
  await runRoutine(fireFor(routine()), broken);
  assert.deepEqual(broken.log, []);
});

test("routines sort enabled first, then by name", () => {
  const list = [
    routine({ id: "c", name: "Malam", enabled: false }),
    routine({ id: "b", name: "Sore", enabled: true }),
    routine({ id: "a", name: "Pagi", enabled: true }),
    routine({ id: "d", name: "Subuh", enabled: false }),
  ];
  assert.deepEqual(sortRoutines(list).map((r) => r.name), ["Pagi", "Sore", "Malam", "Subuh"]);
});
