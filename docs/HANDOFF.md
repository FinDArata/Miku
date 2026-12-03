# Hand-off — handing work to an agent from the island

Hand-off is Miku **0.2.1**'s feature (it was cut from 0.2.0): whatever she already
sees (a task on Today, an event, a Gmail arrival, a note, a Memory result) can be
handed to **Claude Code** in 2–3 clicks, run headless in a project folder, and
watched from the island. It is a runner and a watcher, **not** an orchestrator:
one run at a time, no parallel agents, no automatic approval, no automatic diff.

## The surface

| Where | What appears |
|---|---|
| Today | `→` on an open task or the next event; the Gmail row hands its newest unread |
| Mail card | **Hand to agent** on the open message (the card is not mounted in the 0.1.x deck; the Today Gmail row is the live entry) |
| Hub → Notetaker | **Hand to agent** on a ready note (the island sheet opens with the note's summary) |
| Command bar | `Ctrl+H` on the highlighted result |
| Deck → Agents | the hand-off sessions, with their folder and last outcome |

The **sheet** (`windows/src/views/handoff.ts`) shows: the context being handed
over, the agent (Claude Code), the project folder (recent folders + a path
field), the prompt (pre-filled from the context, editable), the command that
will run, Run / Cancel, and the sessions currently going. **Copy the prompt**
is the generic template: it copies the same prompt so any other agent can be
driven by hand.

## The run

`windows/src-tauri/src/handoff.rs`

1. `handoff_start(project, prompt)` validates that Claude Code is installed,
   the folder exists and the prompt is not empty, then writes
   `local_dir()/Sessions/<id>/meta.json` and queues the session.
2. A single worker thread takes the queue in order (FIFO). For each session it
   calls `claude_code::spawn_folder`, which runs **`claude -p`** with a fixed
   argument list (`--output-format json --permission-mode default`) in the
   project folder. The prompt goes on **stdin**; the program name and arguments
   are literals, so nothing the user typed is ever parsed as a command.
3. `stdout.log` and `stderr.log` are the process's own files. The log is never
   indexed and never leaves this computer.
4. The permission mode is Claude Code's **default**: a tool that needs an
   answer asks through the user's own hooks — Miku's approval card, which
   already exists. Hand-off never approves anything by itself, and never
   applies a diff.
5. Cancel:
   - a **queued** session leaves the line and is marked `cancelled`;
   - a **running** session loses its whole **process tree**
     (`taskkill /PID … /T /F` on Windows, `kill -KILL -<pgid>` on Linux — the
     child is started in its own process group).
6. `meta.json` keeps: id, agent, project, title, prompt, status, start/end,
   result or error. **No secret** is written; the prompt is the user's own
   task text, capped at 20 000 characters.

## Status and results

`queued → running → finished | error | cancelled`.

- `finished`: the process exited 0 and its JSON printed a `result`.
- `error`: a non-zero exit (the last stderr line is kept), a spawn failure, or
  a result Miku could not read.
- A run the previous Miku left behind is shown as `error` on the next start
  ("Miku stopped before this hand-off finished."), never as running.

When a session ends, `windows/src/core/handoff.ts`:

- writes **one document to Memory** (`source: "agent"`, `meta.kind:
  "handoff"`): agent, project, prompt, result/error, time. It respects the
  Memory source switch and the Clear barrier (`memory_put` refuses what the
  barrier would let back in). A cancelled run writes nothing.
- tells the island, which raises a notice card with **Open log**, **Open
  folder**, **Copy result** and **Later** — and records the same line on the
  Notif page.

Ask can therefore answer "what did the agent do yesterday?" from the session
documents: they are ordinary `agent` memories, searchable and citable.

## What it does not do

- No parallel runs, no queue priorities, no token/ budget accounting.
- No auto-approve, no auto-applied diff, no email is sent.
- No new network path: the run is the user's own Claude Code, signed in with
  their own account. Miku reads no credential.
- No replay of a run's conversation: `stdout.log` is the tool's own output.

## Status in 0.2.0 — the go/no-go

The Fase 2 plan makes Hand-off conditional: if spawning Claude Code headless,
its status/log and its cancel are not proven stable, Hand-off moves to 0.2.1
and 0.2.0 ships Today.

On this build machine **Claude Code is not installed** (`claude` is absent;
Codex CLI is present, but its `exec` applies edits without a per-action
approval, which the hard rules forbid). The sheet was exercised in the real
Tauri window (context, editable prompt, command preview, Run disabled without
Claude Code, Cancel), and Today was verified live against the same window
(needs you ordering, next event and Join, tasks and their toggles, unread, Ask,
three skins, reduced motion). The runner's mechanics are unit-tested. But the
real `claude -p` spawn, its approval round-trip and Cancel against a live
process were **not exercised**. The gate is therefore **not passed**: 0.2.0
ships Today; Hand-off is cut to 0.2.1 and stays unannounced until a machine
with Claude Code runs the checklist below.

Checklist before 0.2.1 announces it:

- [ ] `handoff_start` in a real folder: `meta.json`, `stdout.log` and
      `stderr.log` appear, the status goes `queued → running → finished`.
- [ ] A tool that needs permission shows the existing approval card, and Deny
      leaves the run reporting an error rather than hanging.
- [ ] Cancel on Windows takes the `node` children with it (Task Manager shows
      nothing left), and the session reads `cancelled`.
- [ ] Cancel on Linux (own process group) does the same.
- [ ] The finished run writes one `agent` document that Ask can cite.
- [ ] The notice card's Open log / Open folder / Copy result each work.

## Tests

- `windows/tests/today.test.mjs` — Today's aggregation and page key inputs.
- `windows/tests/handoff.test.mjs` — prompt, command preview, session document,
  one write per finished run.
- `src-tauri/src/handoff.rs` — id checking, result parsing, stderr reason,
  labels, queued cancel.
