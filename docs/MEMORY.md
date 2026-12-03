# Memory — Miku’s local index

Miku remembers what she has already read: the Notetaker’s notes, the local
calendar, Google’s events, notices, mail, Gmail headers and the agents’ turns.
Memory is a **local SQLite index** on this computer — never a source of truth,
never telemetry, and nothing is fetched a second time just to build it.

## Where it lives

`settings::local_dir()/memory.db`

- Windows: `%LOCALAPPDATA%\Miku\memory.db`
- Linux: `~/.local/share/miku/memory.db`

One connection is opened on first use and kept; SQLite runs in WAL mode, and
indexing happens on the blocking thread pool. Nothing in the module holds the
connection across an `await`. If the file cannot be opened, Memory is off and
the rest of Miku keeps running — every command returns an error, never panics.

## The shape of the index

```sql
docs(id TEXT PRIMARY KEY, source, source_id, title, body, at, meta, hash, updated_at)
docs_fts  -- FTS5, external content on docs, tokenize unicode61 remove_diacritics 2
cleared_docs(id TEXT PRIMARY KEY, source, hash)  -- what a Clear removed
meta(key, value)  -- schema_version, last_index, cleared_at
```

Triggers keep `docs_fts` in step with `docs` on insert, update and delete.
`id` is `source:source_id`, or `source:source_id#n` for the n-th chunk of a long
transcript. `hash` is a stable FNV-1a of title, body, meta and date: a reindex
that finds the same text rewrites nothing, so a restart never duplicates a
document.

Chunking: a note’s text longer than **1200 characters** is cut into chunks that
overlap the next by **200 characters**, keeping the same `source_id`. Search
dedupes per `source_id`, so two chunks are one result.

## Sources and who owns them

| Source | Owner | Indexed | Retention |
|---|---|---|---|
| `notes` | Rust | title, summary, key points, to-dos, transcript | forever |
| `calendar` | island | date, time, title | 1 year |
| `gcal` | island | date, time, title, description | 1 year |
| `notices` | island | the last notices Miku showed | newest 100 |
| `mail` | Rust | subject, sender, account, date, preview Miku read | 90 days |
| `gmail` | Rust | sender, subject, date — **headers only** | 90 days |
| `agent` | island | agent, project, prompt, final answer, to-dos, last steps; one document per agent turn (Hand-off, shipping in 0.2.1, writes one when it ends) | 90 days |

Rules:

- No new fetch is made for indexing. The notes are `Notes/<id>/note.json`; mail
  comes from the list the Mail pill already read, and its preview only from a
  message Miku actually opened (sorting, the chat’s Mail switch, or the message
  itself). Gmail reuses the header block its IMAP look already fetched.
- **Gmail bodies are never fetched.** Nothing in Memory asks Google for more
  than the envelope headers.
- A `Stop` hook writes one agent document: prompt, answer, to-dos and the last
  steps. The raw transcript/log is never indexed.
- A **Hand-off** run (0.2.1, `docs/HANDOFF.md`) writes one more agent document when it
  ends: `source: "agent"`, `meta.kind: "handoff"`, with the agent, the project
  folder, the prompt, the result (or the error) and the time. It is written by
  the island through `memory_put`, so the source switch and the Clear barrier
  apply; a cancelled run writes nothing and the log itself is never indexed.
- Calendar, Google events and notices are pushed by the island with
  `memory_replace_source` at boot and two seconds after a change (a burst of
  edits is one write). Successive pushes replace the source atomically.
- A source switched off in Settings → General → Memory stops being indexed and
  is hidden from search. Its documents are **not deleted**: switching it back
  on brings them back at once. Notes have no switch.
- **Clear** is the destructive action, and it is durable. It deletes a source
  (or everything) and writes a `cleared_at` barrier in the `meta` table; every
  incremental indexer (notes, Mail's poll, Gmail's watch, the island's pushes)
  skips documents dated at or before it. A document that was really in the
  index also leaves a tombstone in `cleared_docs` (its id and the hash of its
  text): the same text cannot come back from a poll, a push or a restart, even
  when its own date is in the future (a calendar event). Genuinely new
  documents dated after the Clear come in normally, and so does an edited one
  whose own date is after it; an older note or event edited after the Clear
  waits for Rebuild, because its own date still says it was cleared. A restart
  does not undo it. Only **Rebuild memory** lifts the barriers and forgets the
  tombstones.
- A note saved, renamed, summarized or deleted reaches the index at once: the
  Notetaker calls Memory after writing `note.json`. A note still recording is
  indexed at its stop, not once per live-transcript line.

## Search

`memory_search(query, source?, limit?)`:

- The query is reduced to its letters and digits (at most 12 words, 64
  characters each) and every word is quoted as an FTS5 prefix:
  `deploy 2026` → `"deploy"* AND "2026"*`. No raw input ever reaches `MATCH`,
  so `" * - :` and FTS operators cannot change the query.
- Ranking is `bm25()` normalised across the candidates (0 = best, 1 = worst)
  with a recency nudge of at most 0.2: a clearly more relevant older document
  still beats a fresh weak one. `bm25` itself is around 1e-6, which is why a
  fixed recency bonus used to decide everything.
- Sources switched off are excluded in SQL, not filtered afterwards; a
  `source` argument naming a source Miku does not know is an error, not a
  silent “all”.
- The snippet comes from FTS5’s `snippet()` with `[[` and `]]` around the
  matched words. The page renders those markers as `<mark>`; the database
  never returns HTML.
- `source` filters one source; `limit` is 1–50 (default 20).
- Results are deduplicated per `source_id` and then grouped by source in the
  command bar: notes, calendar, Google, mail, Gmail, notices, agents.

## The command bar

`Ctrl+Alt+K` (the Mac’s ⌃⌥M would be AltGr+µ on a German keyboard; K is free on
the French, German, Spanish, Italian, Portuguese and Brazilian layouts the
project checks). It opens as an island view, not a new window.

- ↑/↓ walk the results, `Enter` opens the highlighted one, `Tab` / `Shift+Tab`
  cycle the source filter, `Ctrl+Enter` asks Miku, `Esc` closes.
- Opening a result: a note in the hub’s Notetaker (the id is left in
  `miku.openNote` and the page opens it), the deck’s Calendar on the event’s
  day, the deck’s Notif page, the hub’s Mail page (Gmail lands on General,
  where its account lives), or the deck’s Agents page on the agent.
- Empty, loading and error states are visible. The field takes the keyboard
  only while the view is open, and it gives it back when the view closes.

## Ask Miku

`Ctrl+Enter` in the command bar, or the **Ask Miku** button.

1. The top **8** results are taken with the body behind each, then each body is
   shortened to about a page (1200 characters).
2. A system prompt and a user prompt are built: the rules (only these sources,
   cite `[1]`, `[2]`, say “not found” rather than guess) ride in the system
   turn, the numbered sources and the question in the user turn.
3. The configured provider answers through `chat::memory_once`, a **tool-free,
   one-shot** path: no `Chat` object, no history read or written, no streamed
   `chat-delta` that could appear in the chat view. The Claude API body carries
   no `tools` at all (so no web search); Claude Code runs with `--tools ""`;
   the other CLIs get the no-web flags they support (Gemini policy, Codex
   without `--search`, Copilot `view` only, ZCode `--disallowed-tools
   WebSearch WebFetch`); OpenAI-compatible and local servers get a body with
   no tools. Cursor and Antigravity have no switch for every tool: they run in
   their read-only plan/ask mode, which is the best those CLIs offer.
4. The answer is shown with clickable source cards underneath; those open like
   any result.

No provider configured (no key, no local server, no installed terminal tool):
the search results stay on screen with a line pointing to Settings → Chat. A
subscription switched on but not installed counts as no provider. A provider
error: the error and the results. No hits: Miku says it could not find it and
no provider is called.

Nothing goes over the network while idle. Ask is the only thing here that
sends anything, and only when the button (or `Ctrl+Enter`) is pressed — the
eight sources it shows, each shortened to about a page (1200 characters).

## Rebuild, clear, stats

All three are commands (`memory_rebuild`, `memory_clear`, `memory_stats`) and
Settings → General → Memory.

- **Rebuild memory** lifts every Clear barrier, then reindexes what is readable:
  notes, the Mail list Miku last read, the Gmail headers seen this run, and the
  island’s own sources (re-pushed by it). It returns the new stats.
- **Clear memory** deletes the index (one source, or all) and records a durable
  `cleared_at` barrier. It deletes no note, no mail, no calendar event: those
  are still where they were, and Rebuild brings them back. **Agent turns exist
  only in the index**, so a Clear forgets them for good; the confirmation says
  so.
- **Stats**: documents per source and the size of `memory.db` together with its
  WAL sidecar.

A restart runs the startup pass, which respects both the switches and the Clear
barrier: a Mail poll or Gmail look in the first minute cannot undo a Clear. Mail
and Gmail are rebuilt from what this run already saw (the pill’s last list and
Gmail’s in-memory headers), so older mail that is no longer in the list is not
re-fetched — Memory never adds a fetch just for indexing.

Retention runs at most once an hour (and on rebuild): calendar and Google
events older than a year, mail, Gmail and agent turns older than 90 days, and
notices past the newest 100 are dropped from the index. Notes never expire.

## Privacy

- No telemetry, no analytics, no network call in this module.
- The database holds no secret, token, app password or settings document. The
  account names and senders that are already on screen are indexed; credentials
  stay in the OS keychain.
- Gmail is headers only; Outlook’s bodies never leave the mailbox except the
  preview Miku already read for the pill or the chat.
