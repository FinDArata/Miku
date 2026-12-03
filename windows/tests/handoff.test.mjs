// Hand-off, the island's side (src/core/handoff.ts): the sheet's prompt, the
// command preview, the session documents Memory gets, and the one written per
// finished run — never the log.

import { test } from "node:test";
import assert from "node:assert/strict";
import { installFakeDom } from "./fakedom.mjs";
import { sent, internals } from "./tauri.mjs";

installFakeDom();

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => void store.set(k, String(v)),
  removeItem: (k) => void store.delete(k),
};

const H = await import("../src/core/handoff.ts");

function session(over = {}) {
  return {
    id: "1700000000000-0001",
    agent: "claude",
    agentName: "Claude Code",
    project: "D:\\CODEX\\miku",
    title: "Claude Code · miku",
    prompt: "Fix the failing test",
    status: "running",
    startedAt: 1700000000000,
    endedAt: null,
    result: null,
    error: null,
    ...over,
  };
}

test("the sheet opens on the context it was given, once", () => {
  H.openHandoff({ kind: "mail", title: "Invoice", detail: "Ana · Gmail" });
  assert.deepEqual(H.peekHandoffContext(), { kind: "mail", title: "Invoice", detail: "Ana · Gmail" });
  assert.deepEqual(H.takeHandoffContext(), { kind: "mail", title: "Invoice", detail: "Ana · Gmail" });
  assert.equal(H.takeHandoffContext(), null, "a redraw cannot take it twice");
});

test("the prompt starts with what is handed over, then asks for the work", () => {
  const prompt = H.handoffPrompt({ kind: "task", title: "Write the report", detail: "Due 2026-12-05" });
  assert.equal(prompt, "Write the report\n\nDue 2026-12-05\n\nPlease take care of this.");
  assert.equal(H.handoffPrompt(null), "");
});

test("the command preview shows the fixed arguments and the folder, no prompt", () => {
  const agent = { id: "claude", name: "Claude Code", installed: true, exe: "C:\\bin\\claude.exe" };
  const line = H.commandPreview(agent, "D:\\CODEX\\miku");
  assert.equal(line, "claude -p --output-format json --permission-mode default · miku");
  assert.ok(!line.includes("claude.exe"), "the executable's own path is not what runs");
  assert.equal(H.commandPreview(agent, ""), "claude -p --output-format json --permission-mode default · No folder yet");
});

test("the status words are the page's, in the interface language", () => {
  assert.equal(H.statusLabel("queued"), "Queued");
  assert.equal(H.statusLabel("running"), "Running");
  assert.equal(H.statusLabel("finished"), "Finished");
  assert.equal(H.statusLabel("error"), "Failed");
  assert.equal(H.statusLabel("cancelled"), "Cancelled");
});

test("a finished or failed run leaves one document; a cancelled one none", () => {
  const done = H.sessionDoc(session({ status: "finished", result: "All green", endedAt: 1700000009000 }));
  assert.equal(done.source, "agent");
  assert.equal(done.sourceId, "handoff:1700000000000-0001");
  assert.equal(done.title, "Hand-off · Claude Code · miku");
  assert.equal(done.at, 1700000009000);
  assert.deepEqual(done.meta, { kind: "handoff", agent: "claude", project: "miku", session: "1700000000000-0001" });
  assert.match(done.body, /Prompt: Fix the failing test/);
  assert.match(done.body, /Result: All green/);
  assert.match(done.body, /Project: miku \(D:\\CODEX\\miku\)/);

  const failed = H.sessionDoc(session({ status: "error", error: "Not logged in" }));
  assert.match(failed.body, /Error: Not logged in/);
  assert.equal(H.sessionDoc(session({ status: "cancelled" })), null);
  assert.equal(H.sessionDoc(session({ status: "queued" })), null);
});

test("only a session that crossed into a terminal state is new", () => {
  const prev = new Map([["a", "running"], ["b", "finished"], ["c", "queued"]]);
  const next = [
    session({ id: "a", status: "finished" }),
    session({ id: "b", status: "finished" }),
    session({ id: "c", status: "cancelled" }),
    session({ id: "d", status: "running" }),
  ];
  assert.deepEqual(H.newlyDone(prev, next).map((s) => s.id), ["a", "c"]);
});

test("a finished run reaches Memory once, as one agent document", async () => {
  const real = internals.invoke;
  let list = [session({ status: "running" })];
  internals.invoke = async (cmd, args) => {
    if (cmd === "handoff_sessions") return list;
    return real(cmd, args);
  };
  try {
    H.resetWatch();
    await H.pollOnce();
    assert.equal(sent("memory_put").length, 0, "a running session is not indexed");

    list = [session({ status: "finished", result: "Done", endedAt: 1700000009000 })];
    await H.pollOnce();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const docs = sent("memory_put");
    assert.equal(docs.length, 1);
    assert.equal(docs[0].doc.source, "agent");
    assert.equal(docs[0].doc.meta.kind, "handoff");

    // The same session is not written again on the next look.
    await H.pollOnce();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(sent("memory_put").length, 1);
  } finally {
    internals.invoke = real;
  }
});
