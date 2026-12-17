// Miku Command: what the bar's text means before anything runs. Explicit
// commands (`> …`) never search, inline shapes (12*7, a link) never hide the
// search, and a stray name is never code.

import { test } from "node:test";
import assert from "node:assert/strict";

const { COMMANDS, commandSuggestions, evaluateExpression, formatResult, parseCommandInput, resolvePage, resolveRoutine } =
  await import("../src/core/commands.ts");

const routines = [
  { id: "r-pagi", name: "Ingat pagi", enabled: true, trigger: { kind: "schedule", at: "09:00", days: [] }, action: { kind: "remember", text: "x" } },
  { id: "r-rekap", name: "Rekap hari", enabled: true, trigger: { kind: "schedule", at: "18:00", days: [] }, action: { kind: "remember", text: "x" } },
  { id: "r-agent", name: "Selesai agen", enabled: true, trigger: { kind: "event", event: "agent-done" }, action: { kind: "notify", title: "x", body: "" } },
  { id: "r-malam", name: "Ingat malam", enabled: true, trigger: { kind: "schedule", at: "21:00", days: [] }, action: { kind: "remember", text: "x" } },
];

test("the calculator does arithmetic with precedence, parentheses and signs", () => {
  assert.equal(evaluateExpression("12*7+3"), 87);
  assert.equal(evaluateExpression("(1+2)/4"), 0.75);
  assert.equal(evaluateExpression("2 + 3 * 4"), 14);
  assert.equal(evaluateExpression("-3+10"), 7);
  assert.equal(evaluateExpression("7%4"), 3);
  assert.equal(evaluateExpression("2×3÷4"), 1.5);
  assert.equal(evaluateExpression("1 + -2"), -1);
  assert.equal(evaluateExpression("0.1 + 0.2"), 0.30000000000000004);
});

test("things that are not arithmetic are not evaluated", () => {
  assert.equal(evaluateExpression("42"), undefined, "a bare number is still a search for 42");
  assert.equal(evaluateExpression("10/0"), undefined);
  assert.equal(evaluateExpression("7%0"), undefined);
  assert.equal(evaluateExpression("2+abc"), undefined);
  assert.equal(evaluateExpression("process.exit()"), undefined);
  assert.equal(evaluateExpression("2+"), undefined);
  assert.equal(evaluateExpression("(1+2"), undefined);
  assert.equal(evaluateExpression("1 2"), undefined);
  assert.equal(evaluateExpression(""), undefined);
});

test("results read like something you would type again", () => {
  assert.equal(formatResult(87), "87");
  assert.equal(formatResult(-4), "-4");
  assert.equal(formatResult(0.30000000000000004), "0.3");
  assert.equal(formatResult(1 / 3), "0.3333333333");
});

test("a big finite result never rounds into Infinity, and a pathological paste is a non-answer", () => {
  const big = formatResult(1e308 / 3);
  assert.equal(big.includes("Infinity"), false);
  assert.equal(big.startsWith("3.333"), true);
  assert.equal(formatResult(-1e308 / 7).includes("Infinity"), false);
  // Deep nesting is refused by the length cap before it can overflow the stack.
  const deep = "(".repeat(5000) + "1" + ")".repeat(5000);
  assert.equal(evaluateExpression(deep), undefined);
  assert.equal(parseCommandInput(deep), null);
  assert.equal(parseCommandInput("> hitung " + deep).value, undefined);
});

test("plain words are a memory search, not a command", () => {
  assert.equal(parseCommandInput(""), null);
  assert.equal(parseCommandInput("   "), null);
  assert.equal(parseCommandInput("rapat desain"), null);
  assert.equal(parseCommandInput("42"), null);
  assert.equal(parseCommandInput("ingat kopi"), null, "without > it is just a search for the words");
  assert.equal(parseCommandInput("mailto:me@example.com"), null);
  assert.equal(parseCommandInput("javascript:alert(1)"), null);
});

test("a lone > opens the command list, filtered by what follows an unknown word", () => {
  assert.deepEqual(parseCommandInput(">"), { kind: "help", arg: "", explicit: true });
  assert.deepEqual(parseCommandInput(">  "), { kind: "help", arg: "", explicit: true });
  assert.deepEqual(parseCommandInput("> nope"), { kind: "help", arg: "nope", explicit: true });
  const all = commandSuggestions("");
  assert.equal(all.length, COMMANDS.length);
  assert.equal(all.some((c) => c.keyword === "ingat"), true);
  assert.deepEqual(commandSuggestions("in").map((c) => c.kind), ["remember"]);
  assert.deepEqual(commandSuggestions("ask").map((c) => c.kind), ["ask"]);
  assert.deepEqual(commandSuggestions("zzz"), []);
});

test("every explicit command carries its argument and the Indonesian and English words agree", () => {
  assert.deepEqual(parseCommandInput("> cari rapat"), { kind: "search", arg: "rapat", explicit: true });
  assert.deepEqual(parseCommandInput("> find rapat"), { kind: "search", arg: "rapat", explicit: true });
  assert.deepEqual(parseCommandInput("> tanya apa kabar"), { kind: "ask", arg: "apa kabar", explicit: true });
  assert.deepEqual(parseCommandInput("> ask apa kabar"), { kind: "ask", arg: "apa kabar", explicit: true });
  assert.deepEqual(parseCommandInput("> ingat kopi tanpa gula"), { kind: "remember", arg: "kopi tanpa gula", explicit: true });
  assert.deepEqual(parseCommandInput("> remember kopi"), { kind: "remember", arg: "kopi", explicit: true });
  assert.deepEqual(parseCommandInput("> web cuaca jakarta"), { kind: "web", arg: "cuaca jakarta", explicit: true });
  assert.deepEqual(parseCommandInput("> g cuaca"), { kind: "web", arg: "cuaca", explicit: true });
  assert.deepEqual(parseCommandInput("> ingat"), { kind: "remember", arg: "", explicit: true });
  assert.deepEqual(parseCommandInput("> cari"), { kind: "search", arg: "", explicit: true });
});

test("> hitung evaluates and a broken expression is a calc with no value", () => {
  assert.deepEqual(parseCommandInput("> hitung 12*7+3"), { kind: "calc", arg: "12*7+3", explicit: true, value: 87 });
  assert.deepEqual(parseCommandInput("> calc (1+2)/4"), { kind: "calc", arg: "(1+2)/4", explicit: true, value: 0.75 });
  assert.deepEqual(parseCommandInput("> hitung halo"), { kind: "calc", arg: "halo", explicit: true, value: undefined });
  assert.deepEqual(parseCommandInput("> hitung"), { kind: "calc", arg: "", explicit: true, value: undefined });
});

test("> buka names a hub page or a safe link, and nothing else", () => {
  assert.deepEqual(parseCommandInput("> buka rutinitas"), { kind: "open", arg: "rutinitas", explicit: true, page: "routines" });
  assert.deepEqual(parseCommandInput("> buka ingat"), { kind: "open", arg: "ingat", explicit: true, page: "remember" });
  assert.deepEqual(parseCommandInput("> open settings"), { kind: "open", arg: "settings", explicit: true, page: "settingsView" });
  assert.deepEqual(parseCommandInput("> buka https://example.com/x"), { kind: "open", arg: "https://example.com/x", explicit: true, url: "https://example.com/x" });
  const bad = parseCommandInput("> buka javascript:alert(1)");
  assert.equal(bad.kind, "open");
  assert.equal(bad.url, undefined);
  assert.equal(bad.page, undefined);
  assert.equal(resolvePage("rem"), "remember");
  assert.equal(resolvePage("zzz"), undefined);
});

test("> rutinitas names a routine by id, by name or by a unique prefix; ambiguous is no answer", () => {
  assert.equal(parseCommandInput("> rutinitas r-pagi", routines).routineId, "r-pagi");
  assert.equal(parseCommandInput("> rutinitas ingat pagi", routines).routineId, "r-pagi");
  assert.equal(parseCommandInput("> run rekap", routines).routineId, "r-rekap");
  assert.equal(parseCommandInput("> rutinitas ingat", routines).routineId, undefined, "two names start with ingat");
  assert.equal(parseCommandInput("> rutinitas ingat p", routines).routineId, "r-pagi", "one name starts with ingat p");
  assert.equal(parseCommandInput("> rutinitas nope", routines).routineId, undefined);
  assert.equal(parseCommandInput("> rutinitas", routines).routineId, undefined);
  assert.equal(resolveRoutine("", routines), undefined);
  assert.equal(resolveRoutine("SELESAI AGEN", routines)?.id, "r-agent");
});

test("inline suggestions: an arithmetic expression or an http link, with explicit still false", () => {
  assert.deepEqual(parseCommandInput("12*7"), { kind: "calc", arg: "12*7", explicit: false, value: 84 });
  assert.deepEqual(parseCommandInput("https://example.com/a?b=1"), {
    kind: "open",
    arg: "https://example.com/a?b=1",
    explicit: false,
    url: "https://example.com/a?b=1",
  });
  assert.equal(parseCommandInput("http://localhost:3000")?.kind, "open");
  const inline = parseCommandInput("12*7");
  assert.equal(inline?.kind === "calc" && inline.arg, "12*7");
});
