# Changelog — Miku

## 0.3.0 — 2026-12-27

### A new Miku window

- **Menu bubbles.** The window opens on Miku with one bubble per page (Dictation, Notetaker, Remember, Routines, Agents, Mail, Wardrobe, Settings; Linux has no Mail), each with her own prop and pose and a live status line. The pages have a narrow column with prop icons that a keyboard and a screen reader can name.
- **Settings in eight parts**: General, Island, Sound & notifications, Lyrics, Dictation & microphone, AI & accounts, Shortcuts, Privacy & data. Dictation holds Words, Styles, OK Miku and Statistics as tabs; Mail is one page. Search and old links land on the same settings.
- **Settings → AI & accounts picks who answers** the routines that ask Miku.

### One ribbon for every notice

- Messages, app notifications, agent approvals and questions, a finished or failed agent, breaks, calendar, updates and routines all come down as one piece of the island, with Miku beside the message.
- A notice leaves after 10 seconds unless the pointer is on it. **Approvals and questions stay until you answer**; "Later" keeps a small flag to open them again. A long command must be read with **See all** before Allow or Always work.

### Lyrics

- **A thin ribbon** while a song plays, with the words running along it; point at it for the small Miku, the two lines and the buttons.
- **The floating card can be see-through**, down to the words alone.
- **No lyrics, no card.** The words open only when they are found, and a video that is not music never gets them. An ordinary browser video needs a record matching its title, singer and length.
- **Change lyrics**, a window of its own (card menu, the magnifier on the ribbon, or the tray's Find lyrics…): results grouped into matches, other versions and other artists, tried on as you pick them and kept per song with **Use**.
- **Album covers come from Apple** (the iTunes Search API): the song's name, artist and album are sent, only while that window is open. **Settings → Lyrics → Album covers** turns it off.
- **Miku moves** (Settings → Island, on by default) keeps her moving when Windows animations are off.

### Removed

- The island's chat, hand-off, memory search, Miku Command (`>`), weekly recap, quick wardrobe, quick settings and empty view, with their shortcuts.
- The **Mark as read** button on LINE and Discord notices.
- Mail's AI plans (and the "Sent by Miku" list), the coding session history, and the lyrics translation switch.
- Miku stops recording session history. A `recap.json` or sent-mail list already on your computer is left where it is; delete it yourself if you no longer want it.

## 0.2.5 — 2026-12-16

### Miku remembers, keeps a routine, and takes a command

- **Miku Ingat — facts, a journal, and meaning.** The new **Ingat** page holds facts you tell Miku to keep (add, edit, forget) and a dated journal of what happened (notes, mail, meetings, agent turns), all in the same local SQLite memory as everything else. Facts live in their own `remembered` source, are always searched, and show up in **Ask Miku** with their sources cited. Search is hybrid: FTS5 keywords plus, when a local embedding model is set (Ollama or LM Studio on this computer — nothing leaves it), vector similarity fused with Reciprocal Rank Fusion. Embeddings refresh automatically on remember and edit; the page shows how many documents are indexed, with **Index now** and **Clear index**.
- **Rutinitas Miku — triggers on a clock or an event.** The new **Rutinitas** page lists, toggles, runs now, edits and deletes routines. A routine fires at `HH:MM` on the weekdays you pick, or on an event (`agent-done` when a Claude Code turn finishes). Its action can remember a fact, show a notification, ask Miku, open a page, or open an `http(s)` link. A Rust timer tick every 15 s emits `routine-fire`; `routines-state.json` remembers the last fired minute so a restart or a repeated tick cannot run the same routine twice. Text templates accept `{0}`, `{date}`, `{time}`, `{event}`, and three ready-made recipes are one click away.
- **Miku Command — `>` at the search bar.** Typing `>` at the top of the Memory page opens a command line that understands Indonesian and English: `cari/find` searches, `tanya/ask` asks Miku, `ingat/remember` saves a fact, `hitung/calc` calculates, `buka/open` jumps to a page, `web/g` searches the web, `rutinitas/run` runs a routine, and `help` lists them all. Arithmetic typed without `>` (`12*8+3`) is evaluated inline by a small recursive-descent parser — no `eval` — and `http(s)` URLs are offered as they are typed. Suggestions match pages, routines and keywords; a calculator result can be copied.
- **Review hardening.** An explicit `>` is required before any command runs, so a search is never mistaken for a command; links are limited to `http(s)`; routines are validated on both the Rust and the TypeScript side (clock, weekdays, event, page, action); routine ids stay stable when a routine is renamed; remembered text is rendered as text, never as HTML; the new settings fields default cleanly so existing settings files keep loading. The 80-odd new strings ship in all 15 extra languages (16 including English), and new tests cover the parser and the routine runner.

## 0.2.4 — 2026-12-16

### Nothing slides under the Miku head any more

- **The closed pill's next event.** In the mochi style `closedContent` returns the upcoming event without the equaliser flag, and `island.ts` keyed the `.synth` strip and its 32 px left inset on that flag — so for the last fifteen minutes before an event the strip lost its inset and the line (`20:00 Bayar wifi promo · 5m`) was drawn from x = 0, through the head. The strip, its inset and the width reservation (`SYNTH_HEAD`, plus `SYNTH_EXTRA` while the equaliser is live) now follow the style itself whenever there is a line; the equaliser still shows only while a song is playing.
- **The compact island's clock.** The notch is 184 px wide and the clock sat in `left: 50; right: 56` (78 px, or 48 px with the plan gauge on `right: 86`) with a full `Wed, Dec 16  12:22 PM` hour line (~100–120 px) and no overflow handling, so it ran under Miku's head on the left and under the plan gauge on the right. `compactClock` (`core/closed.ts`, tested) now measures the lines in the island's own font and picks the widest shape that fits: `date  time` on one line, `date` over `time` stacked, or the time alone in a smaller face. The gauge sits at `COMPACT_PLAN_RIGHT = 12`, the clock's right edge is `12 + gauge width + 8` (50 = centred when the gauge is off), and with no gauge the clock is properly centred in the pill.
- **"⇱ Detach lyrics" over Next.** The detach button was absolutely positioned at `right: 14` while the transport was flex-centred; in long translations (Turkish, French, …) it reached back over the Next button. The control row is now a `1fr auto 1fr` grid with the transport in `.ms-nav` and the detach label clipped with an ellipsis in its own column (full text stays in `title`).

## 0.2.3 — 2026-12-15

### A tab that was left paused is not a pause

- **The flash of the last song over a video.** 0.2.2 stopped the *hold*, but the browser then handed back the previous song's paused tab a second later, and Miku read that report as "this song was playing, it is paused now" — the pause grace, ten seconds of words for a song nobody is listening to. A song now loses its turn when something that is **playing** takes the session: the next report for it is not a pause of something just playing but a tab left paused, and a paused tab has no words (`takeoverState`). A glance at a *paused* tab still bridges the flap.
- **The grace is spent once.** Past `HIDE_AFTER_PAUSE_MS` the song must be heard again before its words return; a tab handed back a minute later no longer starts the grace over (`pauseGrace`). The same applies to a hold that ran out.
- Both rules are pure functions in `lyrics/state.ts` with their own tests, so the next report of this kind is answered by a test rather than by an argument.

## 0.2.2 — 2026-12-13

### The words stop when the sound does

- **The last song's words over the next video.** One browser publishes **one** media session for all of its tabs, so switching to a YouTube video (or a stored stream, or the homepage with nothing playing) replaces the song's report with a title that is not a song. 0.2.1 kept the old words through that switch for twenty seconds as a grace period for a glance at another tab — long enough to see a rap record's lines over a stranger's game stream. The hold is now a bridge across the flap between a browser's tabs, four seconds, and it is granted only when the song **was heard playing** and what took the session is **not** playing itself: a video that plays is what the ears are on, and the words go with the song (`island/island.ts`, `lyrics/state.ts`).
- **Words for a tab that never started.** Opening a YouTube tab that holds yesterday's paused video put its lyrics on screen for the pause grace, though that song had not played a note in this session. A song earns that grace by playing: a track first met already paused is silence, and silence has no words. When the song does pause after playing, the grace is unchanged (`HIDE_AFTER_PAUSE_MS`).
- **And the pill comes back on its own.** The song's return used to draw into a pill that the takeover had hidden, so the words only reappeared after a manual pause/play. A returning song now refreshes the pill itself — the hold is short because nothing is lost by ending it.
- **A hold shows the line the song reached.** While another session owns the screen the words were drawn against *that* player's clock, so a frozen line jumped to another timeline. The hold now keeps the song's own position, and the artwork and title stay the song's.

### Under the hood, for the same report

- **A video title's tail is not part of the song.** `Maria-n : Call my name, Again | GODDESS OF VICTORY: NIKKE OST` is one song's video and its game's album in one string; the pipe tail is dropped before anything is asked (`clean_query`), and the part after the colon is asked as a song of its own (`after_colon`) — the way to NetEase's *Call my name, Again* instead of the album's title theme.
- **A dug-out title must fit the length.** A title dug out of a wrapped video name (a title run, or the after-colon tail) is accepted only from a record whose own length is within three seconds of the track — it no longer rides the credit rule that a name-and-artist match counts as exact. That is how a 3:09 album theme came to stand over a 4:39 song.
- **NetEase answers with words or a timeline, not only with yrc.** Songs that carry a plain synced `lrc` and no `yrc` were dropped as if they had nothing; they are read now.
- **The cache is asked again.** The store moves to `miku.lyrics.cache.v4`; entries written by 0.2.1 were answered with the old question (the pipe tail, the credit rule) and are dropped on first read, so every song is asked once more with the fixed one.

## 0.2.1 — 2026-12-13

### The words of the song, not another's

- **Wrong lyrics over a YouTube video — found, and why it happened.** A browser that never gets a media session from the page (a feed of Shorts, an ad, a tab still loading) reports its tab's **document title** instead, and no artist at all: `(451) YouTube` is a tab with four hundred notifications waiting. A video of song length then passed for a track, LRCLIB was asked about `(451) YouTube`, and the search answered with a record that merely carried one of the words — a rap song called *YouTube* — whose lyrics were cached and worn by the video. Everything below closes that path.
- **A site naming itself is not a song, and is not asked about.** `(451) YouTube`, `YouTube Music`, `Shorts` and `YouTube Studio` are refused before any service is asked, on both sides (`lyrics/song.ts` and `lyrics.rs`), and the answer is remembered so the same tab is not asked again in a loop. A song may be called *YouTube*; a site names nobody as its singer, so a credit line still tells the two apart.
- **An empty artist is no longer a wildcard.** When the player names nobody, every record of a search used to count as credited, which is how the first hit became "this song". Now the record's own length is the only credit there is, and a guessed answer is shown only if that record plays within three seconds of the track (`lyrics.rs`, `lyrics/fetch.ts`). The record's name, credit and length travel back to the window so the guess can be checked there too.
- **The cache stops handing the words back.** Entries kept from a tab title — an entry with no artist and a site's name, or a title opening with `(451)` — are swept out when the cache is read (`miku.lyrics.cache.v3`) and never written again. Anyone who saw the wrong words on 0.2.0 keeps them no longer: the first launch of 0.2.1 clears them.
- **And the pill stops reading as if the words were the video's.** The lyrics pill no longer borrows the live track's title or artist when the words belong to another track (an empty artist used to fall back to the video's channel over a song's lines), and when the next track arrives while a fetch is still on its way the old lines are cleared instead of sitting under the new track's name.

### What 0.2.1 does not do

- **Hand-off is not in this build.** 0.2.0's notes moved it to 0.2.1; this release is the lyrics fix, and the Hand-off checklist in `docs/HANDOFF.md` — a live `claude -p` spawn, its approval round-trip and Cancel — is still the go/no-go for it. It ships when that is exercised.
- Everything else stands as 0.2.0 left it: Windows first, search is lexical, Gmail is headers only.

## 0.2.0 — 2026-12-03

### She remembers, and the morning has a page

- **Memory — a local index, not a second brain in the cloud.** Miku now keeps what she has already read in one SQLite file on this computer (`%LOCALAPPDATA%\Miku\memory.db`, `~/.local/share/miku/memory.db`): the Notetaker's notes (summary, key points, to-dos, transcript), the local calendar, Google's events, the notices she showed, classic Outlook's list and the previews she actually read, Gmail's **headers only**, and one document per finished agent turn. Nothing is fetched a second time just to index it, there is no telemetry and nothing in this module touches the network. Every source except Notes can be switched off in Settings → General → Memory without deleting what is already indexed; a switched-off source is hidden from search and comes back when switched on.
- **The command bar, `Ctrl+Alt+K`.** Search the index as an island view: results grouped by source, with the matched words marked and their date; ↑/↓ walk them, `Enter` opens one, `Tab` cycles the source filter, `Esc` closes. A note opens in the hub's Notetaker, an event on its day in the deck's Calendar, a notice on the Notif page, a Gmail result on the account in Settings, an agent turn on its Agents page. It is a keyboard view: the field takes the keyboard while it is open and gives it back when it closes.
- **Ask Miku, with citations.** `Ctrl+Enter` (or the Ask Miku button) takes the best eight results with the body behind each (shortened to about a page) and runs **one** tool-free chat turn: the configured provider answers from those sources only, cites `[1]`, `[2]` and says plainly when the answer is not in memory. The Claude API body carries no `tools` (so no web search), Claude Code runs with `--tools ""`, the other CLIs get the no-web flags they support, and OpenAI-compatible/local servers get a body with no tools. No chat history is read or written and no streamed delta reaches the chat view. Without a provider the search results stay on screen with a line to Settings → Chat. **Ask is the only thing here that sends anything, and only when the button or `Ctrl+Enter` is pressed — the eight sources it shows, each shortened to about a page.**
- **Clear and Rebuild, durable by design.** Clear deletes a source (or everything) and writes a `cleared_at` barrier, so a Mail poll, Gmail look, island push or restart cannot bring the same text back; a switched-off source is never indexed, and agent turns exist only in the index and are lost for good. Rebuild is the one thing that lifts the barriers and forgets the tombstones: what is still readable on this computer comes back. Retention is the newest 100 notices, one year for calendar/Google events, 90 days for mail, Gmail and agent turns, forever for notes.
- **Today — the deck's first page.** One screen for what needs you: the agents waiting on an approval, a question or a stop, the one that waited longest first; today's next timed event with its countdown and Join; the open tasks from your own list, the Notetaker's and the agents' (each text once, the list that can act on it first); the unread notices, Gmail and classic Outlook; and one line to ask Miku about your memory. The **Add a task** row now sits under the scrolling list, not inside it, so a busy day never hides it; `+N more` really reveals the rest (it used to set a flag the page cache never saw); and a waiting agent with no tool step behind it wears its state — *Waiting for approval*, *Waiting for an answer*, *Stopped with an error* — instead of a blank line.
- **The deck keeps its bearings.** Ten pages scroll sideways, and the open tab is always brought into view whichever way the page was chosen: a tab, the `‹ ›` arrows, a notice, a Memory result. Meeting stays reachable from the arrows and the strip; no page grows a horizontal scrollbar.

### What 0.2.0 does not do — and what comes next

- **Hand-off is not part of 0.2.0.** It is cut to **0.2.1** and stays unannounced
  in this changelog, the README and What's New: the sheet and its runner are in
  the tree, but a real `claude -p` spawn, its approval round-trip and Cancel
  against a live process were not exercised on this build machine (Claude Code
  is not installed). The checklist in `docs/HANDOFF.md` is the go/no-go for
  0.2.1.
- Search is **lexical** FTS5 with a small recency nudge, not embeddings: it finds the words you remember, not a paraphrase. Ask reads the best eight results, not the whole index.
- Gmail is **headers only**; a Gmail body is never fetched. Outlook's body is indexed only after Miku really read it for the pill, the sort or the chat. No mobile app, no skills, no two-way calendar.
- **Windows first**: 0.2.0 ships the Windows installer. The Linux build and its CI follow in a later release; the Linux gate was waived for 0.2.0.
- **MSI**: for single-user PCs. The MSI registers itself per-machine (`ALLUSERS=1`) but installs its files under the `%LOCALAPPDATA%` of the user who runs the installer; multi-user support follows in 0.2.1.

### Release gates

- **Ask against a real provider**: **waived explicitly by the release owner** for
  this build. It was not run and is not claimed as passed; the unit tests and the
  no-provider path are what 0.2.0 stands on.
- **Linux CI**: **waived explicitly by the release owner** for this release. No
  branch/PR was pushed and the workflow was not run; Linux is not claimed as
  passed, only as unexercised.

## 0.1.15 — 2026-12-01

### The click stays on what is drawn

- **The folded island takes the mouse only over what it draws** — while a notice card or Miku's hanging sign was up, the whole window took the mouse: the window is sized around them and the sign reaches right, so its empty mirror on the left swallowed clicks meant for what sits underneath (a right-click there even brought up WebView2's own Back / Refresh / Save as menu). The window now follows the shape the page pushed — the union of the capsule and the card or the sign — and the folded hover test reads that shape too, ignoring a push measured before a resize rather than trusting it. Linux gets the same shape through its input region.
- **No browser menu on the island** — a right-click on an empty part of the window no longer offers Back, Refresh, Save as or Print: the island has no page to go there. The menu is refused document-wide, except in text fields where copy and paste live.

## 0.1.14 — 2026-11-29

### The pages that arrived silent

- **Settings holds the dictation's switches again** — the keys, the microphone, the voice model, the Notetaker's summaries and the history draw under Settings at last; they had shipped a header over a blank body since 0.0.8. The island's settings retire from that page: their General lives on **The island**, where the rest of the island's switches always were — and the island tab the page carried was only ever a copy of it.
- **OK Miku draws again** — the island's OK Miku tab shows the wake word, the voice that answers and the ElevenLabs key. It too had arrived empty every time it was opened.
- **The Mail tabs draw again** — Overview, Rules, Banned words and VIP fill in under Mail instead of standing there blank.
- Old deep links keep their bearings: a `hub-page` for `settings` lands on Settings, and `islandSettings` lands on the island's General. A new test opens every page the window can show, so a tab that paints a header over nothing now fails the suite instead of waiting to be clicked.

## 0.1.13 — 2026-11-29

### In the order you look

- The deck's tabs follow the day: **Agents** first and the deck opens there, the **Calendar** beside it, **Notif** next — and **Shelf** rests at the end, where a drop anchor belongs. The `‹ ›` cycle and the arrows walk the same order.
- The morning card's buttons follow its line: announcing mail grows an **Open Gmail** button beside the calendar's — the primary one is whatever came first — and a line about chats alone carries just its OK. A briefing about email no longer leads to the calendar.
- The hook log names its agent now — `hook PreToolUse agent=Some("zcode")` — so a missing pill can be told from a silent relay.

## 0.1.12 — 2026-11-29

### The calendar speaks up

- A new closed-island style, **The next event**: today's next timed event — Miku's own and Google's together — as `14:30 Standup · 25m`, and the time when the day is done. The time-like styles also give way to it in the last quarter hour; a deliberate pick (the usage, the song, nothing, hidden) keeps its say, and a song playing keeps the capsule on the music.
- Five minutes before an event starts, a card grows out of the capsule — once per event, and tried again while the island is busy, so an imminent event is never dropped silently. When the event's Google description carries a Meet, Zoom or Teams address, the card grows a **Join** button: the ICS parser keeps the DESCRIPTION now, folded and escaped, and on every occurrence of a repeating event.
- All-day events never speak: nothing starts in five minutes on a whole day.

### Good morning

- One card after the launch greeting, when the island is quiet and nothing else waits: the hour's word — morning, afternoon, evening — over one line of today's events with their first time, Gmail's unread arrivals and the chats waiting, and a **Calendar** button that opens the deck on the day. A quiet morning shows nothing at all.

### Gmail, read-only

- Settings → General → **Gmail**: your address and an app password (Google Account → Security → 2-Step Verification → App passwords — Google writes it in groups of four, and the spaces never reach IMAP). The keys live in the Credential Manager like every other one, and **Save** runs one real IMAP look: a refused login says so in the form, in its own words.
- The watch looks a minute apart. EXAMINE opens the inbox read-only and BODY.PEEK reads the FROM and SUBJECT header lines only — the bodies never leave Google's server, and nothing here can mark a mail read or write anything. New mail (a UID above the watcher's mark; the first look only sets the mark, so a mailbox already full of unread never replays) grows a card out of the capsule — who wrote, what it says, **Open Gmail** — into the Notif page, and into the morning line's count.
- Rust speaks IMAP through the small, frozen `imap` crate over the OS's own TLS, so Linux builds read Gmail too.

## 0.1.9 — 2026-11-29

### A day, up close

- Clicking a day in the Calendar opens the day: its events (Miku's own with their remove, Google's with their badge) take the area the grid used, in a list that scrolls — the island keeps its size, the month is one ‹ away. No more squinting at two short lines under the grid.
- The feed fetch leaves a line in the log (`ics: HTTP … bytes … events`), so an address that answers with an HTML page instead of a calendar — and looks like an empty month — can be told from a genuinely quiet one. A live Google feed was fetched through the parser's own path while building this: 27 events, December's holidays among them.

## 0.1.8 — 2026-11-28

### The settings tests, caught up

- The Rust suite had seven failures left behind by 0.1.3: the settings fixtures never learned the `dock` preference (added with the dock), and two maps in them were not in the sorted order a `BTreeMap` writes (serde_json's `preserve_order` compares order too). The fixtures now carry the dock and the sorted maps — 427 Rust tests pass, none skipped.

## 0.1.7 — 2026-11-28

### The calendar address, actually saved

- Pasting the private iCal address and pressing Save did nothing: the Credential Manager refuses keys outside its own list, `gcal-ics-url` was never added to it, and the refusal never reached the screen (the page cache never saw the error). The key is in the list now, and a refused save says so in the form.

## 0.1.6 — 2026-11-28

### The Calendar page, whole

- The Calendar page never fit the deck: the widget area is 222 logical pixels deep, and a six-row month grid with the picked day's agenda and the note-down form is ~275 — so the last grid row, the picked day and the form were quietly cut off, and with 0.1.5's link hint the whole bottom was gone. The deck now takes the window's full height (320 — it was always there, the card just didn't use it), the grid sits closer (the event dot keeps its row), and the link hint or a fetch error shows in the empty-day line instead of adding a row. The picked day, the agenda and the `G` / `+` buttons are all on screen again.

## 0.1.5 — 2026-11-27

### Google Calendar, and a calmer island

- The Calendar page can show a Google calendar now: paste the calendar's private iCal address (Google Calendar → the calendar → Settings and sharing → Secret address in iCal format) and its events arrive read-only, wearing their badge next to Miku's own notes. Nothing is written to Google; the address lives in the Credential Manager like every other key, and the fetch is bounded like every other request. The parser keeps up with the recurrences a personal calendar keeps (daily, weekly with days, monthly, yearly, count, until), skips cancelled instances and excluded dates, and draws UTC times in this computer's zone.
- The messages card grew a mark-read: a small ✓ beside the text marks every unread conversation read — receipts follow the Settings switch — without opening anything.
- The toast cards answer the hand now: a click or a right-click puts a notice away instead of being waited out. A waiting permission or question keeps its buttons as the only way out.
- The browser's right-click menu (Back, Refresh, Save as, Print) is gone from the island — text fields keep copy and paste, and Miku's right-click is still the wardrobe. The closed island no longer takes the mouse over empty screen beside it either: the hanging card's hit box is the union of the capsule and what really hangs, not a band as wide as the sign's mirror.
- LINE and Discord toasts leave one line in the log — shown, or held because the app is in front — so a missing notice can be told apart from a swallowed one.

## 0.1.4 — 2026-11-25

### The lag, found and put to sleep

- The island and the Miku window had started to stutter: the dock's page never slept. The dock window exists from launch (it must — a WebView2 window created later comes up blank), even when the dock is off, and WebView2 keeps a hidden window's `visibilityState` at "visible" — so its page walked the whole window list and rebuilt its bar every two seconds, for ever, in a webview nobody sees, decoding its icons again each time.
- The page now idles until the dock really shows (`dock-visible` from the dock module) and stops the moment it hides. A poll that would draw the same thing rebuilds nothing — an idle strip touches no DOM and re-decodes no icons. Everything glides again.

## 0.1.3 — 2026-11-25

### A Calendar page

- The deck's ninth page: the month's grid (Monday first), today lit in Miku's teal, a dot on every day that holds an event, and the picked day's agenda under the grid. A small form notes a thing down — a title and an optional time — and the ✕ takes it off again. Events live in this computer (the island's localStorage, like the notice history), nothing is sent anywhere, and the past is dropped after a year.
- The tab wears a dot while today holds an event; Miku holds her leek up on the page when something is remembered today, and waves when the day is free.

### Miku's dock

- A new strip at the bottom of the screen, next to Windows' own taskbar, not instead of it. The apps the user pinned launch with a click; the windows that are open show as one button per app with a dot per window — a click brings the app up (restored first when it was put away; a tap of ALT lets Windows allow the switch, and when the foreground lock refuses it, the taskbar button flashes), a right-click puts the app's windows away. The "+" pins a new app with a name and the path of its exe.
- Icons are read from the window's own icon — or the exe's, without loading it — and handed to the page as small PNG data URIs. The strip never takes the focus; only the pin form asks for the keyboard, and gives it back.
- Turned on from Settings → General or the tray's new "Dock" item; off until then. On Linux the dock is launcher-only for now — the window list comes later.

## 0.1.2 — 2026-11-22

### Every PC notification, with Miku

- The setting that brought LINE and Discord into the island is now "PC notifications in the island": it reads every app's toast from Windows' notification list, still only while it is on, still nothing sent anywhere. Any other app is named from its handler (Outlook, Edge, Settings, a phone app mirrored by Phone Link…). WhatsApp's toasts are skipped, since it has its own link, and so are Miku's own.
- A notification from any other app is only a notice: Miku drops out of the capsule with a "!" over her head, her headset rings, a "!" card floats down into her hands while a glass card slides out beside her, and she goes back up on her own after about four seconds. No buttons and nothing left hanging under the capsule. LINE and Discord keep their own card with Open and Mark as read.

### A new Notif page

- The deck's Notif page has one header line (the unread count, mark all as read, clear), a chip per app that sent something instead of fixed Chats / Agents / System filters, and two-line rows, so about twice as many fit.
- Unread rows wear the same pink "!" as the incoming notice. A row's actions (open, mark as read, remove) show on hover. Messages in a row from one sender stack into one (×3, "+2 more") and unfold on a click.
- Only LINE, Discord and agents open something on a click; any other app's notification is only shown.
- While something is unread Miku holds her phone, buzzing now and then with a "!" on its screen; with everything read she is happy, and with the page empty she sleeps.

## 0.1.1 — 2026-11-21

### Miku opens as a hologram

- The launch greeting no longer follows the shape Miku inherited from Coucou (a card drops, the mascot pops up with her name beside her, the card shrinks back). There is no island at first: a projection disc lights up on the desktop, and Miku is rendered into its column of light slice by slice, feet to head, glitching in her variant's colour, until she is solid and holds her pose of the day among drifting 0/1 bits. Then she shrinks up into whatever the island folds to — the compact notch, the closed strip, or nothing when the closed island is off — and the island takes over exactly where she landed. The spoken hello is unchanged.
- The Miku window no longer opens along with Miku: "Open this window when you open Miku" is now off by default, and still in Settings for anyone who wants it.

### Her face in the notch

- The compact notch and the closed strip show Miku's face instead of her whole figure, which was a smudge at that size. Hats from the wardrobe keep their crown.

### She sulks when poked

- Three quick pokes no longer make her dizzy and swap the island for a pink "Too many hits" card. She sulks for three seconds in one of five new poses picked at random (pout with a puffed cheek, huff, sulk, stomp, glare), and the island keeps the view it had.
- On the open island a speech bubble pops over her head with one of six lines, and she says it out loud (spoken cues made with VOICEVOX:四国めたん). Pokes on the deck's own full-length Miku now reach her; before, they hit a hidden Miku behind it.

### No Coucou bubble at launch

- The blue "…" activity badge the old greeting drew at its end is gone.

## 0.1.0 — 2026-11-21

### A new face for the app

- The app icon is Miku's face now, not her whole figure: her head and the leek she holds up, on a teal rounded tile. The bust it replaced shrank to a smudge at taskbar sizes; the face and the tile still read at 16 px. It is still drawn by the mascot engine itself (`scripts/gen-icons.mjs`), in the leek pose, so the icon cannot drift from the Miku the app shows.

## 0.0.9 — 2026-11-20

### A card with nowhere to go presses the toast itself

- A chat card whose toast named no place to open — Discord writes none — no longer just opens the app as a whole. The click goes to the Notification Center, finds the toast by the title it read from its payload, and presses the card with a real click: the same activation a click on the toast itself performs, the one that lands in the chat it was shown for. Invoke and `DoDefaultAction` proved to be no-ops on these cards, so the press is the click. The center folds back down unless it was already open or the app took the front, and a toast that never shows falls back to opening the app.

### A launch that goes where the toast pointed

- A target an app itself wrote is now followed everywhere. `line://` targets were dropped before; a `discord.com` address becomes the app's own `discord://app/open#<route>` form; and the target reaches the toast card, the hanging messages card and the deck's notice history instead of only one of them.

### A README that shows the app

- The README now shows the app itself — the karaoke stage, the widget deck, the capsule and the agent notices — in screenshots that sit on a dark themed backdrop instead of a flat white.

### A door for contributors

- `CONTRIBUTING.md` tells a newcomer where the app lives, what to run before a pull request, and where the strings go; `LICENSE-ASSETS.md` draws the line between the MIT-licensed source and the Miku brand, and says plainly how the Hatsune Miku designs the build draws are used.

## 0.0.8 — 2026-11-19

### A relay that vouches for itself

- Every connection to the Windows relay pipe is checked against the user's SID before it may drive the island — the same rule the Linux relay always applied through `peer_cred()`. The pipe's own DACL is the creating account's default (SYSTEM, Administrators, the user — nobody else), the hook keeps its check of the server, and a pipe name that falls back to `USERNAME` says so in the log, on both ends.
- `pipe.rs` carries tests for the first time: the decision wait (ack, a decision that beats the ack, decline, both timeouts, a channel that closes), the pending-request map, and the one-payload reader (chunks, a stream without a newline, the size cap, a broken connection).
- One panic no longer lingers: the runtime `Mutex`es of the relay, Spotify, the desktop Mochi, the shortcuts, the settings and the island take a poisoned lock in stride instead of panicking forever after.
- A Discord or LINE toast whose app is already in front is never shown as unread — the toast that was clicked, or arrived while reading, no longer leaves a sign hanging after the message was read.

### An island that comes back

- A destroyed island window rebuilds itself with the same shape tauri.conf.json gives it: the approvals, the LINE / Discord notices and the agents page live there, and the hub was already the only one that healed. It stands down when the app is exiting.
- A killed WebView2 process that the environment restarts used to leave every page blank — a white hub, no island — with nothing to say it had happened. The pages heartbeat now, and a content watch destroys one gone silent: the island rebuilds itself at once, the hub at its next open.
- The LINE & Discord toggle hides on Linux, where there is no Windows notification store to read.

### A warmer welcome

- A brand-new install gets a hello card once: who Miku is, and the one setup worth doing, with a button that opens the Miku window. What's new keeps skipping first installs, as before.
- The wardrobe is reachable from Settings → General → Miku's look — it used to live behind the tray and `Ctrl+Alt+G`.
- Thai and Traditional Chinese join the picker: sixteen languages now, and a system set to a Traditional Chinese region reads 繁體中文 instead of English. Filling the catalog kept every existing translation intact (858 strings, none lost).
- The dance comment that claimed the desktop Mochi only dances on Linux is gone: the dance runs wherever the desktop Mochi does.

### A Miku called Miku everywhere

- The Windows README speaks of Miku with her name and her pronouns, the paths the code really uses (`miku-hook.exe`, `miku.sock`, `%LOCALAPPDATA%\Miku`, `~/.config/miku`), and the sixteen languages; the installer copyright says © FinDArata; docs/AGENTS.md's approval list and the relay's `miku_agent` tag match the code.

### Pages that are there before their answers are

- Hub pages paint at once; the island's deck keeps its pages. A hub page puts its band and tabs up the moment it is clicked — the sections' reads go out in one parallel batch instead of twenty-odd lined up in a row, and a page that cannot build leaves a note instead of standing blank. The deck mounts a page it has already built as it stands when the user comes back to it, with a small entrance that bows out when the system asks for less motion; a page already on screen still redraws its clocks and polls, its key asks the history's and the shelf's version counters instead of stringifying whole lists on every sync, and the canvases are sized only when their size actually changes.

### Romaji that reads the way a song sings it

- The readings a dictionary gets wrong in a lyric read right: 力 the dictionary tags as the "-ryoku" of a compound (魅力, 権力) is chikara here and stands as its own word — 悲しみ怒り力に変えて (CHEMISTRY's Period) came out "ikariryoku"; a compound verb the dictionary cut apart reads as one word again — 駆け巡る came out "kake meguru" — and 辿り着いた came out "ki" where 着る ("to wear") was stealing the reading; a word the song gave a reading of its own (ずっと側で) never glues onto the word before it, while こちら側 keeps its gawa. The notice cards' romaji line shares the fix.

## 0.0.7 — 2026-11-18

### The same Miku, drawn for less

- Her colours and canvas gradients are built once and reused instead of rebuilt every frame for every drawn Miku — the island, the minis, the deck and the stage threw away thousands of strings and objects a second for values that never change. Her frames iterate their tweens and particles in place, and the per-frame lookups of the day's season are asked twice a minute at most.
- The deck's pages, the hanging sign, the header icons and the lyrics header rebuild only when their content actually changed, not on every state event; style writes that repeat the last frame's values are skipped, and the stage's clock writes once a second instead of five.
- Identical Spotify reports no longer wake the island's DOM, and the canvas contexts every painter asked for each frame are found in a WeakMap.

### A backend that stops repeating itself

- Music bands in silence went out to three windows about ninety times a second; now nothing moves on the wire until a level moves. Spotify reports, integration cards, the machine's health and the artwork skip an emission when the payload is byte-identical to the last one.
- One HTTP client per proxy class is shared by lyrics, weather, chat and the update check — one TLS handshake per host instead of one per request — and the PC notification watcher keeps its database connection between ticks instead of opening wpndatabase every three seconds.
- The lyrics spot saver sleeps until the window moves again, and a hook event's recap save runs off the async pool with its write order kept.

### A lighter launch

- The recap history (up to 16 MB) is parsed at first use instead of before the first window shows, and the hook-exe copy and the Credential-Manager sweep moved off the launch path.
- The what's-new file (97 KB) is parsed only when the card may show, not at every boot, and the lyrics cache is parsed once per window instead of on every song.

## 0.0.6 — 2026-11-18

### Permissions and questions come down from the notch

- An agent asking for permission no longer opens the island: a yellow card comes down from the notch, as the mockup draws it — who asks, the command (or file, or URL) in a mono box, Allow, Deny, Always and Later. A question comes the same way, its answers as pills (tick several and press Done), several questions one after the other, Answer in terminal.
- The card stays until it is answered. Later folds it: Miku hangs under the capsule with "needs permission" on her sign, and a click brings the card back. Other notices never cover it, and a queue shows "one more waiting".
- Opening the deck while a request waits moves the card aside; closing the deck brings it back. A new request folds an open deck.
- A fresh card ignores clicks for its first 600 ms, so a click meant for another window never lands on Allow. Always still only stops that tool from asking again; the request on screen still waits for Allow.
- A question with nothing to pick from gets its own card: answer it in the terminal, with a button to open it.

### A pose of her own on each page of the deck

- On the PC page Miku types at her laptop while the machine is calm, thinks with a hand on her chin once it gets busy (CPU from 60 % or RAM from 80 %), and goes dizzy when it strains (CPU from 85 % or RAM from 90 %).
- Music: she holds her leek while nothing plays, and sings when a song does. Focus: proud before a round, thinking while it runs, yawning on the break. Agents: a peace sign while none is working.

### What's new comes down from the notch

- The card after an update is a notice from the notch now, not a page in the island: ♪ What's new, the version, what it brings as small chips, OK and All changes.
- Coucou's leftovers are gone: the "Your Miku so far" page and its Buy Miku a coffee button (and the site's Support development button), which led to Coucou's own Stripe page, and the What's new entries of Coucou's releases.

## 0.0.5 — 2026-11-18

### Word-by-word karaoke

- NetEase Cloud Music is now the first lyrics source: its lyrics are timed word by word, so each word lights up as it is sung. Settings → Lyrics turns it off; LRCLIB stays the fallback for any song NetEase does not have.
- A Korean, Japanese or Chinese song prefers lyrics in its own script over a translation; a bracketed alias ("연애의 조건 (Love Options)", "BESTie(베스티)") names the song and the singer.
- A line timed only as a whole fills over the time its syllables take at the song's pace, so a break with no blank stamp no longer drags the wipe. A word held longer than 5 s with a music break folded in fills where the voice is, instead of glowing through the music.
- The lyrics show on Lock to top as soon as words land, take the lyrics text colour in the island, and a wrapped line fills its first row, then its second.

### Songs a browser plays find their words

- A video title that wraps the song's name — 『鳴潮』先取ラジオEP3.0──モーニエ「Unwritten in the Stars(星々に触れられるなら)」, 《予以明日的花束 A Bouquet for Tomorrow》 — no longer hides it from NetEase and LRCLIB: the names inside the title (the quoted one first) are asked for as well, so the song under the wrapper is found.
- NetEase's own filing of a song counts: "Unwritten in the Stars（若能触及群星）" is "Unwritten in the Stars" — an alias in another script is the same song, while "(Remix)" and "（Instrumental）" still are not.
- A record only the length vouches for is refused: a stranger's "Paperplane" (238 s) no longer sings for a game's "Paper Plane" — LRCLIB's credited answer beats it.
- Full-width and corner brackets (（）「」『》) and quotation marks ("Paper Plane") are read as brackets, where only ()[]【】 were before.
- A song asked for and missed before the ask got this smart is asked again (the remember-nothing list starts fresh).

### Lyrics during an instrumental break

- A long stretch of music alone — a long intro, an interlude, a break folded into a word of a NetEase lyric — shows a small "♪ …" in the lyric's place instead of a line that sits lit or sings over the music. A pause of seconds keeps the line where it was; past five, the music takes over, and the words come back with the voice.
- NetEase's and LRCLIB's "instrumental, please enjoy" placeholders (纯音乐，请欣赏, "Instrumental", a lone ♪) are no longer sung: they mark the break as a gap, saying nothing.
- A break's span no longer sets the pace every line is sung at, so a line no longer crawls slowly through the music that follows it.

### Kanji read more of what the song says

- A Japanese song is Japanese however many of its lines are kanji-only: one kana settles it, so kanji-heavy songs are romanised again instead of being mistaken for Mandarin and left as written.
- A word the dictionary has no reading for is read kanji by kanji (a table of a few hundred common kanji), instead of leaving the kanji in the middle of the rōmaji.
- Half-width katakana (ｶﾞ, ﾊﾟｰﾄﾞ) widens and reads like its full-width self.
- A lyric reading (二人 as futari, 側 as soba after の, …) is matched at the word it belongs to: 一人称 keeps its own reading, and a word built on the same kanji in another song is never rewritten.

### Notices fold away when read

- Opening Discord (or LINE) itself counts as reading its messages: the unread sign under the capsule folds away on its own, and the Notif page marks them read — no click needed. Windows sends no receipt back, so the app in front is the signal.
- A finished agent's notice does the same: the Claude app, an editor or a terminal in front counts as seeing it, and its card and hanging sign fold away.
- If a chat app ever writes in its toast where a click should lead (Discord writes none today), the island follows it and opens that chat instead of the app as a whole.

## 0.0.4 — 2026-11-16

### Karaoke lyrics

- The line being sung in the floating lyrics fills with teal from left to right, in time with the song, and stops when the song is paused. Lyrics without timing stay as they were.

### New versions come down from the notch

- A new Miku now arrives as a notice card under the notch, like a message, instead of opening the island: old → new version, the release's headline, Update now · What's new · Later. Update now shows the download's progress right on the card.
- Folded away, Miku hangs under the capsule with the version on her sign (and the download's percent while it runs); a click brings the card back. Later hides her until the next day.
- Asked for from the tray or Settings, the island still opens on the update as before.

### Cleaner notice cards

- The black frame around a notice card is gone: the card and Miku float over the screen.

## 0.0.3 — 2026-11-16

### A sound for each kind of notice

- Settings → General → Notice sounds: LINE, WhatsApp, Discord, the agents and the other notices each pick their own sound — Miku's usual one, none, another of hers, or a file of yours (Choose file… copies it into the sounds folder). ▶ plays it.
- LINE and Discord notices now ring at all (they were silent).
- By default Miku says who rang, in her own voice: ラインきたよ！, ワッツアップきたよ！, ディスコードきたよ！, お知らせだよ！ for the other notices, and the agent's name when one finishes (クロード、できたよ！, Codex, Cursor, Gemini, Copilot, or エージェント for the rest).

### Miku speaks more

- New spoken cues: a permission card (これ、いいかな？), a rate limit (ちょっと休憩だって), a prompt sent (はじめるね！), being petted (えへへ), shaken (目が回る〜), poked (もう〜！) or slapped (いたっ！), a break reminder (ちょっと休もうか？), a file caught on the Shelf (キャッチ！), a new version (新しいバージョンだよ！), and こんばんは！ when Miku opens in the evening. メールきたよ！ is there to pick in Notice sounds.
- Every cue now uses the same voice (VOICEVOX:四国めたん), the six older ones included.

### Romaji, apart for lyrics and notices

- With romaji on, the floating lyrics show only the Latin line; the Japanese or Korean words are no longer repeated under it.
- Notices have their own switch, "Romaji under notices" in Settings → General, for the line under a Japanese or Korean message (card and Notif page).
- Kanji the dictionary read wrong are written as sung: 側 / 傍 (soba), 何て (nante), その後 (sono ato), 貴女, 其処, 如何して, 一番星, 秋桜, 蒲公英.

### Every island card on her stage

- The permission, question, error, finished, break, What's new, chat and wardrobe cards lose the upstream colour washes. A card is lit like the overview: a bar along its top and a spotlight on the floor where Miku stands, in teal, or pink when something went wrong.
- The weekly recap is a stage panel with its numbers on small tiles, and the image it shares is her stage at night: teal and pink spotlights, a glowing floor grid.
- With no queue behind a permission card, its empty counter pill no longer shows.
- The desktop Miku window is titled Miku, and the upstream Mochi and Kanon design files are gone from the repository.

### New versions show on the island

- The deck's top bar has an update chip when a new version is out (or its download percentage), and the Miku window's menu has an update button. Both open the update card; the bar scrolls sideways so Close always fits.

### Lyrics only for songs

- A video's length alone no longer makes it a song: the floating lyrics need music in the title, an album, or a music channel (Topic, VEVO). A YouTube Short no longer opens them.
- LRCLIB's search answers only for the very title with its singer or its length.
- The floating lyrics window has no shadow or border.

## 0.0.2 — 2026-11-16

### The main menu is a concert stage

- The Miku window's menu keeps its idea (Miku in the middle, the sections in an arc over her head) on a new stage: two spotlights from the rig in her colour and pink, a faint five-line staff across the hall, and a floor grid running away under her feet. The skins tint it all.
- Every bubble is now a small Miku with a face of her own and the page's prop: a house (Home), a dress (Wardrobe), a mic (Dictation), a notepad (Notetaker), a book (Words), a palette (Styles), a gear (Settings), a leek (The island) and a letter (Mail). She stays still until her bubble is hovered, then moves. The bubbles sit at equal steps along the arc, so the last two no longer overlap.
- Opening a page moves her to the left column in that bubble's pose, and she keeps it while the page is open, including when you switch pages from the chips or the search.
- The page panel is glass with a teal-to-pink rim; the section chips sit on one track with the open one lit, titles get an accent line, and cards a soft top light.

### Miku catches your files

- The upload view is gone: a file dropped on the island lands on the deck's Shelf page. Miku catches each one and holds it while its copy into the inbox runs, with a copy bar, then shelves it.
- The shelf lists what she caught (kept a week), opens a file, shows it in the file manager, drags it back out of the island, or takes it off.

### Messages ring her headset

- A message notice has her headset ring and the bubble drop into her hands. The notice card and the Notif page show each chat app's own mark.

## Unreleased

### Closing the Miku window asks first

- The window's X now asks whether to minimize Miku to the tray (the island, your agents and dictation keep running) or quit her. Escape or a click outside cancels; a second X while the question is up hides the window anyway, so it can never get stuck.
- Fixed: closing the Miku window on Windows left a white, empty copy of it on screen until it was opened again.

### The Apple apps are gone from the tree

- Miku is Windows and Linux first, with no Apple plans for now, so the upstream Mac app, iPhone app, widgets and notification extension are removed, with their assets, the iPhone Live Activity relay, the Homebrew cask, the Mac scripts and tests, the Mac CI and the iPhone pages of the site.
- The string catalog the translations come from now lives in `windows/src/i18n/Localizable.xcstrings`, and the What's new check in `windows/scripts/test-whats-new.py`.
- The site no longer offers a Mac download or Android companion: the home, support, privacy and terms pages describe the Windows and Linux app only.

### The launch greeting is a live stage

- Miku no longer drops in, bounces and slides aside the way the old marshmallow did. The footlights come on from left to right, a spotlight falls on her mark, and she rises through the stage floor on a lift, waves to the crowd, and watches her name light up karaoke-style beside her.
- Classic Miku is surrounded by notes; Snow gets falling snowflakes and Sakura falling petals, all in her skin's light.
- She ends with a small bow and one pulse of the footlights, about a second sooner than before (3.45 s instead of 4.6 s), then settles in the compact island as usual.

### The open island is her stage too

- Opened, the island is no longer a plain black box: it is lit from above in the skin's colour, with a row of footlights breathing along its front edge. Closed, it keeps the notch's black.
- The tabs sit in one track, the open one lit in the skin's colour; the header icons light up the same way on hover, and the close button turns red.
- Cards are glass instead of grey slabs. On the overview, a spotlight falls where Miku stands, and the agents sit on an LED grid as channel strips, each with its colour as a lit bar, glowing in that colour on hover.
- Primary buttons wear the skin's colour, and views come up from below the way she does, instead of zooming in.
- The overview is one stage across the whole island instead of two side-by-side cards: Miku on her mark, and one pill's slide beside her. A pager in the header (a dot per slide, in its colour, plus ‹ ›) shows where you are; swipe sideways on a trackpad, drag the stage, or press ← / → to move. A slide that wants a look rings its dot in the badge's colour.
- **Edit** in the pager lists every pill that can have a slide, the ones on first: click to switch one on or off (the same four slots as Settings, saved right away). Escape or the check mark ends it.
- A pill's own slide reads like a title card: what kind of pill it is in small spaced capitals in its colour, its name large, then its state as a chip and what can be done as capsules on one line.
- Changing slides has its own sound, `slide`: two glassy notes a fifth apart, like a music box turning a page, synthesised in `gen-sounds.mjs`. It is the 30th sound, and like the others it can be replaced by a file of your own.
- The launch greeting says hello out loud, a different line each time, picked at random from three: "待ってたよ！", "今日もよろしくね！" and "一緒にがんばろうね！". They are spoken by VOICEVOX:四国めたん, pitched up, and never say her name (the voice is not Miku's and must not pass for it), and committed in `windows/voice/` (`scripts/voice-cues.mjs --only=greeting-` renders them again).

### Miku's rooms wear Miku: the hub and the pill, redrawn

- The hub is rebuilt around a **Home** page: one card per thing (dictation, agents, integrations, the chat's model, OK Miku) and a way into each page from it. The sidebar's active row carries a teal bar, the brand is a teal gradient, and pages arrive with a short fade instead of a jump.
- The pill wears the same colours: a thin capsule that breathes teal while resting, controls that arrive one after another when it opens, teal audio bars, and teal buttons and bubbles.
- The bands on top of each page keep their page's colour, but the particles and the two waves along their floor now mix Miku's teal and follow the dictation level.

### Skins: the wardrobe paints the whole window

- The wardrobe's choice of Miku — classic, Snow, Sakura, or the season's — is now the interface's theme, not only her hair. Each skin is its accent plus the surfaces and text derived from it, handed to the stylesheets as `--skin-*` properties, so the hub, the pill and the island's small accents change together and fade between colours instead of snapping.
- The accent of each skin is that Miku's tie, straight from her palette, so the window and the character can never disagree about which skin is on.
- The skin is remembered across launches, so the window opens in its own colour rather than flashing the default first.
- A **Wardrobe** page in the hub shows the three Miku side by side with Miku herself as the preview; hovering one tries it on every window, clicking keeps it. Home carries a Skin card with the same way in.
- Trying a skin on never writes it down: a hover is not a choice.

### Outfits are drawn on Miku again

- Outfits had been switched off wholesale when Miku was redrawn as a chibi: their anchors still described the old round Mochi head, so a hat would have floated. The anchors now follow her own head — the hair cap at (150, 64), 88×80 — and the party hat, the witch hat and the crown sit on her crown.
- The preview leaves room above the character for the tall hats, which were having their tips cut off by the canvas.
- Covered by tests that record the drawing calls: they fail if outfits are ever switched off again.

### Cheaper frames, same picture

- The body outline and the gradients (back hair, the two twin-tails, the skirt, the irises) are made once per variant and canvas instead of every frame; the outline is rebuilt only while the mailbox morph is running, and the iris gradients are kept per rounded gaze.
- The chat's streaming answer is drawn once a frame instead of once per token, and only its last block is rebuilt: the blocks above it are already final in a stream.
- A compact island with mini bots no longer stops its frame loop. Their engines breathe on their own and are not the island's engine, so the loop used to stop between their frames and leave them frozen mid-breath.
- The lyrics pill redraws and romanizes only when the line changes, as the full lyrics card already did; the words of a line are kept once romanized.
- Colour strings (`rgba(…)`) are cached, the bot glow writes no style when nothing changed, and every canvas — Mochi's, the mini bots', the pill's, the measuring one — keeps its drawing context instead of asking for it per frame.

### Background work: less disk, fewer wakeups

- `settings.json` saves are debounced: a burst of changes writes at most once a second, the latest snapshot winning, through the same temp-write/fsync/rename. Dragging Mochi across the desktop or moving a settings control no longer costs one full serialization and fsync per event. A save that must be on disk before it returns (installing hooks) still writes at once, and quitting flushes whatever is pending.
- `miku.log` keeps one open handle and rotates to `miku.log.1` past 1 MB instead of deleting the history.
- Integration pollers now live and die with their pills: switched off, their tasks are cancelled instead of waking every 15–300 s only to decline the work. GitHub's pulse and activity loops follow the same rule.
- Every poller shares one `reqwest` client, so its connection pool and TLS sessions survive between ticks; the forges keep a separate no-redirect client for their tokens.
- The pipe relay searches only the bytes that just arrived for the newline that ends a payload, instead of rescanning the whole buffer per chunk — large diffs no longer read quadratically (app and hook alike).
- The hook reads its own SID once per process, `cli_candidates` caches found CLIs (an empty answer is retried), the Outlook process check is cached for two seconds, and Codex's app-server is given a moment to exit on its own before the whole tree is killed.

### Build

- The generated sounds are 22.05 kHz instead of 44.1: the chimes are quiet and sit under 1 kHz, so the installer carries about 1.1 MB less with nothing audible lost.
- `predev`/`prebuild` rebuild the release hook only when `hook/` (or the workspace manifests) is newer than the binary, instead of relinking an LTO binary on every run.

### No console window, in a debug build too

- `windows_subsystem = "windows"` used to be gated on `not(debug_assertions)`, so a debug build opened a console window on every start. It now applies to every build; a debug run that wants the log back sets `MIKU_CONSOLE=1`, which attaches to the terminal that started it (`AttachConsole`) instead of opening a window of its own.

### Active pills: a list over the cap no longer locks the page

- `sanitizeDeclared` now enforces `MAX_DECLARED` (4). A `settings.json` holding five declared pills — written by hand, or by an older build — used to be read as it was: Settings → Active pills then read "5/4 slots in use" and disabled **every** switch that was not already on, so no pill could be added (ZCode's included). The list is now cut to the cap on load, which is what makes the page usable again.
- The page also names the pills that hold its slots but are not listed on it (the services, declared in Integrations), and a switch clicked while full says why instead of doing nothing.
- Covered by a test with a real five-entry list.

### ZCode: a coding tool you can make the main pill

- `agent_zcode` moved from the Agents category to Where you code, so it appears in Settings → Active pills → Main tool next to Claude Code, Cursor, Antigravity and Codex. The Mac's catalog has no ZCode pill, so this is Windows' own entry.

### ZCode agent integration

- Added **ZCode** to Settings → Agents and the agent pill catalog (`agent_zcode`), and to Settings search (both the Agents section and Your AI subscriptions).
- Miku can preview, install, and uninstall ZCode process hooks in `~/.zcode/cli/config.json` without replacing the user's plugins, MCP servers, or existing hooks. The hook uses argv directly, forwards `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, and `Stop`, and preserves the user's watchdog Stop hook.
- Installing also writes `hooks.enabled: true`: ZCode runs no hook at all while that flag is off, so the entry would otherwise never fire. Uninstalling removes only Miku's entries and leaves the flag alone rather than guessing what it was.
- ZCode hooks are read when a new task starts; existing tasks keep their current hook set. The relay is fire-and-forget and does not answer permission requests on ZCode's behalf.
- Covered by Rust tests that round-trip a config shaped like a real one (a `Stop` watchdog, `plugins`, `mcp`): the user's entries come back byte-identical after uninstall, and installing twice leaves one entry per event.

### ZCode in the chat, on your subscription

- Added **ZCode** to Settings → Chat → Your AI subscriptions (`cli_relay.rs`). It has no API-key mode, so the row is subscription-only, like Cursor's and Copilot's: the chat is answered by `zcode --prompt`, signed in with the account the CLI already has.
- Each turn runs headless in plan mode — `--output-format json --mode plan --no-color` — and the prompt goes in as an argument, because the CLI has no stdin mode. A dropped file is read with no web at all (`--disallowed-tools "WebSearch WebFetch"`), as for Gemini.
- ZCode has no `--model` option: the model is the one chosen inside the tool, so the picker's chip names the tool alone.
- The answer is the `response` field of the CLI's JSON. A turn whose `projection.status` is `error` or `failed` says why, or falls back to the last line of stderr; a signed-out CLI is reported with the command to fix it (`zcode login`).
- Covered by tests for the command line, both JSON shapes (the CLI indents its output over several lines), the failure paths and the switch.

### Lyrics: on from the first launch, in the top pill

- `lyrics.shown` now defaults to **on** (it was off), with `placement` still `island`: a song that starts draws its words in the compact island without anyone opening Settings first. Settings → General → Floating lyrics is where they are turned off.
- A `settings.json` written before `lyrics.placement` existed read it as `""`, which is neither surface: `lyricsInIsland()` said no and the pill stayed empty. `placement` is now normalised on load — missing, empty or unknown values read as `island`, and only `floating` is the other one.
- The Music pill is declared at launch when lyrics are on. The island draws lyrics from that pill's events, so without it there was nothing to draw at all, and auto-showing lyrics declared it only once a song had already started.
- The island no longer draws the pill before `build()` has made it: `State.subscribe` runs in the constructor, ahead of the DOM, and a report arriving then would have touched an undefined element.
- A track skipped to while another track's words were on the way cleared its own key and was never asked about again, leaving the pill blank for that song. The key is now reset so the next report asks.
- A words-less answer no longer sticks for the whole song. LRCLIB's `503` in busy minutes is retried after a 20 s cooldown instead of blanking the pill until the next track; a song it genuinely has no words for is left alone (the page already remembers the miss).

### MiniLyrics: only for songs

- The player's program now reaches the page (`Track.source`: Windows' app user model id, the MPRIS bus suffix on Linux), so a browser playing YouTube can be told from one playing YouTube Music.
- `src/lyrics/song.ts` decides whether a track is a song: a music player or a Spotify id is one; a title naming a video ("reaction", "podcast", "full movie", "#shorts", …) or a length under 45 s / over 15 min is not. Unit-tested as a full table.
- A video gets no lyrics card and no LRCLIB query; the card says "This is not a song" for the moment before it hides.

### Lyrics: a browser is not a music player

- Detection now classifies the source first. Music players and Spotify ids stay songs; **browsers need positive music evidence** — an "official audio/video/lyrics" marker, an `Artist - Title` shape under 12 minutes, or a non-empty album. A browser video with none of that is its own verdict: no card, no pill, no LRCLIB query.
- Video markers and an impossible length still win over every music hint.
- New setting **Show lyrics for videos too** (`lyricsVideos`, off by default) restores the old permissive behaviour.
- The pause grace period is cancelled when playback resumes, and declaring the Music pill automatically now emits `settings-changed` so a later save cannot undeclare it.

### Lyrics: Japanese kanji read as rōmaji

- `@sglkc/kuromoji` (IPADIC, Apache-2.0) is loaded lazily, only for a Japanese song: `私の心` → `watashinokokoro` instead of `私no心`.
- The dictionary is not in a JS chunk: a Vite plugin serves it in dev and copies the twelve `.dat.gz` files to `dist/dict/`. A failed load leaves the kanji as written.
- The song's language is decided from all its lines, so a kanji-only line in a Japanese song no longer gets Mandarin pinyin.

### Lyrics: in the top pill by default

- `lyrics.placement` (`island` default / `floating`) picks the surface; the floating window keeps its remembered spot and only appears for `floating`.
- The compact island grows to 440×96 with the previous, current and next lines, sharing the same romanisation and LRCLIB cache, and shrinks when the song stops or the pause grace runs out.
- Right-click the pill to detach it; the card's menu returns it to the top.

### Smarter lyrics search

- `clean_query` strips release tags from a title — `(Official MV)`, `[Lyrics]`, `【M/V】`, `(Color Coded Lyrics)` — inside out, and leaves a song's own parenthetical name alone.
- `lyrics_fetch` now tries `/get` exact, then `/search` with the artist, then `/search` with the title alone (a browser often reports the channel as the artist).
- The best search record is picked, not the first: synced words beat plain ones, and a record whose length is the track's own beats a different master. Instrumentals are never the answer.

### System pill

- New `integration_system` pill: CPU, memory and, on a laptop, the battery, read every three seconds with `sysinfo` (a new dependency, `system` + `multithread` only). Nothing leaves the computer, and polling stops when the pill is off.
- The card shows one gauge per figure, coloured calm → amber → red, with memory as "used / total GB".
- The battery is watched separately (once a minute, whatever the pill is doing), so Mochi can react to it.

### A living desktop Mochi

- `timeMood` gives him the hour: a morning greeting (once a day), a sleepy mood late at night, the odd yawn after lunch.
- `idleAntic` fills a quiet moment (90 s with nothing to do, then every 20–45 s) with a glance around, a wink, a proud pose or a yawn — never while dancing, asleep, paused or being dragged.
- The charger going in is a `love`, and the battery reaching 20% is a `surprised`: edges, so each happens once.

## 0.1.0 — unreleased

First Kanon release: a fork of [Coucou](https://github.com/Louis-CFM/coucou) by Louis Raillé (upstream 0.5.9), rebuilt as its own brand for Windows, Linux and Android.

- Rebrand Coucou → Kanon across the Windows/Linux app and the Android companion; app identifier `com.findarata.kanon`, product name `Kanon`
- Pairing protocol renamed on both sides: mDNS `_kanon._tcp`, QR scheme `kanon://pair`
- Agent hook binary renamed `kanon-hook`; named pipe `\\.\pipe\kanon-<sid>`
- Updater points at `FinDArata/Miku` releases (tags `windows-vX.Y.Z`)
- `LICENSE-ASSETS.md` rewritten for the fork; upstream history archived in [`docs/CHANGELOG-COUCOU.md`](docs/CHANGELOG-COUCOU.md)
- Pending: the Kanon mascot, app icon and sounds (the inherited Mochi character, icon and sounds stay © Louis Raillé and must not ship in distributed builds)

## History

Everything before 0.1.0 happened upstream, when this project was called Coucou:
see [docs/CHANGELOG-COUCOU.md](docs/CHANGELOG-COUCOU.md).
