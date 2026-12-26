// The sample answers screenshots.mjs gives the pages in place of Rust: made-up
// people, projects and numbers. Runs in the page before its own scripts.
(() => {
  const now = Date.now();
  const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
  const pad = (n) => String(n).padStart(2, "0");
  const day = (offset) => {
    const d = new Date(now + offset * DAY);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  const settings = {
    language: "id", soundEnabled: false, autoCloseInterval: 30, mochiOutfit: "none", mikuVariant: window.__variant ?? "classic",
    weatherCity: "Jakarta", hooksInstalled: true, pcNotifications: true, mainPill: "integration_claude",
    activeIntegrations: ["integration_github", "integration_spotify", "integration_calcom"],
    memoryEmbedModel: "nomic-embed-text",
    lyrics: { shown: location.pathname !== "/index.html" || !!window.__placement, placement: window.__placement ?? "floating", spot: null },
    dock: { shown: true, pins: [{ name: "Terminal", path: "C:\\Apps\\terminal.exe" }, { name: "Musik", path: "C:\\Apps\\musik.exe" }] },
    routines: [
      { id: "r1", name: "Catatan pagi", enabled: true, trigger: { kind: "schedule", at: "09:00", days: [1, 2, 3, 4, 5] }, action: { kind: "ask", prompt: "Apa saja jadwalku hari ini?" } },
      { id: "r2", name: "Agen selesai", enabled: true, trigger: { kind: "event", event: "agent-done" }, action: { kind: "notify", title: "Agen selesai", body: "Selesai jam {time}" } },
      { id: "r3", name: "Istirahat sore", enabled: false, trigger: { kind: "schedule", at: "15:30", days: [] }, action: { kind: "notify", title: "Minum dulu", body: "Waktunya jeda sebentar." } },
    ],
  };
  const art = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="#39c5bb"/><stop offset="1" stop-color="#e12885"/></linearGradient></defs><rect width="200" height="200" fill="url(#g)"/><circle cx="100" cy="100" r="52" fill="none" stroke="#fff" stroke-width="10" opacity=".8"/><circle cx="100" cy="100" r="14" fill="#fff"/></svg>')}`;
  const spotify = {
    running: true, installed: true, playing: true, position: 14, positionAt: now, shuffle: false, repeat: false, volume: 60,
    track: { id: "sample:1", title: "Contoh Lagu", artist: "Miku Demo", album: "Album Contoh", duration: 184, artUrl: "sample-art", source: "Spotify" },
  };
  const hit = (id, source, title, snippet, ago) => ({ id, source, sourceId: id, title, snippet, at: now - ago, meta: {} });
  const mail = (id, senderName, address, subject, ago, unread) => ({ entryId: id, storeId: "s", account: "saya@contoh.id", senderName, address, subject, date: now - ago, unread, flagged: false, local: "" });
  const stats = (words, dictations) => ({ words, dictations, seconds: words / 2.3, wordsPerMinute: 138, minutesSaved: Math.round(words / 65) });
  const note = {
    id: "n1", title: "Rapat rilis aplikasi", titleEdited: false, start: now - 3 * HOUR, end: now - 2.5 * HOUR, app: "Zoom", status: "ready",
    speakers: [{ id: "me", name: "Saya", color: 0, isMe: true }, { id: "a", name: "Raka", color: 1, isMe: false }],
    lines: [
      { id: "l1", speaker: "a", start: 4, end: 9, text: "Build terakhir sudah lolos semua tes." },
      { id: "l2", speaker: "me", start: 10, end: 15, text: "Bagus, kita rilis hari Senin." },
      { id: "l3", speaker: "a", start: 16, end: 21, text: "Catatan rilisnya aku tulis besok." },
    ],
    summary: "Tim sepakat merilis versi baru hari Senin setelah catatan rilis selesai.",
    keyPoints: ["Semua tes sudah lolos", "Rilis dijadwalkan hari Senin"],
    todos: [{ id: "t1", text: "Tulis catatan rilis", owner: "Raka", due: day(1), done: false }, { id: "t2", text: "Siapkan installer", owner: "Saya", due: null, done: true }],
    error: null, startLocal: "",
  };
  const rule = { id: "m1", name: "Tagihan", enabled: true, conditions: [{ field: "subject", value: "invoice" }], action: { kind: "important" } };
  const update = {
    consent: false, current: "0.3.0", latest: null, canInstall: true, phase: { kind: "idle" }, check: "upToDate", platform: "windows",
  };
  window.__sampleUpdate = { ...update, latest: { version: "9.9.9", headline: "Contoh kartu versi baru", pageUrl: "" } };

  const KEYS = new Set(["github-token", "calcom-api-key", "vercel-token", "anthropic-api-key"]);
  const agent = (id, name, installed) => ({ id, name, installed, path: `~/.${id}/hooks.json`, hookReady: true, approvals: true, note: "" });
  const agents = [agent("codex", "Codex", true), agent("cursor", "Cursor", true), agent("gemini", "Gemini CLI", false)];
  const wa = { on: false, link: { state: "off" }, conversations: [], unread: 0, sending: false, sendError: null, down: false };

  const answers = {
    boot: { settings, screen: { x: 0, y: 0, width: 1920, height: 1080, scale: 1 }, version: "0.3.0", hookPath: "", cursorPoll: true },
    fit_zoom: false, hub_shown: true, dock_shown: true, lyrics_visible: true,
    lyrics_prefs: { romanize: true, placement: "floating", videos: false, showOriginal: true, opacity: 0.25, fontSize: 16, textColor: "#ffffff", background: "#08090c" },
    // Written for these pictures: no real song's words.
    lyrics_fetch: { synced: "[00:02.00]これは見本の歌\n[00:12.00]画面のための言葉\n[00:22.00]青い光がゆれる\n[00:32.00]また明日ね", words: null, plain: null, exact: true },
    spotify_refresh: spotify, spotify_installed: true,
    // Change lyrics: made-up records and covers for the song above. `__finder` picks the case.
    lyrics_search: () => {
      if (window.__finder === "offline") throw new Error("offline");
      if (window.__finder === "empty") return [];
      const { title, artist, album, duration } = spotify.track;
      const hit = (id, more, ...lines) => ({ id, title, artist, album, duration, words: null, plain: null, synced: lines.map((t, i) => `[00:${String(i * 8 + 2).padStart(2, "0")}.00]${t}`).join("\n"), ...more });
      const mine = ["hikari no tsubu ga odoru", "kimi no mado made todoke", "chiisana koe de utau yo"];
      return [
        hit("1", {}, ...mine),
        hit("2", { album: "Kumpulan Lagu Terbaik", duration: duration + 1, synced: null, plain: mine.join("\n") }),
        hit("3", { title: `${title} (Live)`, album: "Konser Contoh", duration: duration + 37 }, "minna, genki?", ...mine),
        hit("4", { artist: "Grup Lain", album: "Album Lain", duration: duration + 3 }, "neon rain on my window", "count the beats until the morning", "nobody sleeps on this train"),
        hit("5", { title: `${title} (Cover)`, artist: "Penyanyi Contoh", album: "", duration: duration + 6 }, ...mine),
      ];
    },
    lyrics_cover: (a) => {
      if (window.__finder === "covers-off") return null;
      const art = { [spotify.track.album]: ["#0f4c5c", "#f6bd60"], "Album Lain": ["#d62839", "#ffd6e0"], "Kumpulan Lagu Terbaik": ["#5b2a86", "#f4a259"] }[a.album];
      return art ? `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="${art[0]}"/><circle cx="50" cy="56" r="26" fill="${art[1]}"/></svg>`)}` : null;
    },
    finder_visible: false,
    hooks_status: { installed: true, planRelayInstalled: true, settingsPath: "~/.claude/settings.json", hookPath: "miku-hook.exe", hookReady: true },
    agent_hooks_list: agents, agent_hooks_status: { agent_codex: true, agent_cursor: true }, claude_ready: true,
    secret_present: (a) => KEYS.has(a.key), key_ready: (a) => KEYS.has(a.key),
    subscription_status: [{ provider: "anthropic", tool: "Claude Code", installed: true, on: true, signIn: "claude", installUrl: "", subscriptionOnly: false }],
    chat_models: [], claude_api_models: [], list_monitors: [{ key: "primary", label: "Layar utama" }], custom_sounds: [],
    shortcuts_status: { actions: [], blocked: null, command: "miku.exe --shortcut" },
    update_status: update, update_check: update, whatsapp_island: wa,
    whatsapp_settings: null,
    widget_system: { cpuPct: 23, ramPct: 58, ramUsed: 9.3e9, ramTotal: 16e9, battery: { pct: 82, charging: true }, uptime: 19400, cores: 12, top: { name: "Code", cpuPct: 7 }, diskUsed: 310e9, diskTotal: 512e9, netDown: 1.8e6, netUp: 240e3 },
    widget_weather: { place: "Jakarta", temp: 30, humidity: 74, wind: 9, code: 2, hours: [30, 31, 31, 29, 28, 27].map((temp, i) => ({ time: `${pad(12 + i)}:00`, temp, code: [2, 2, 3, 61, 61, 3][i] })) },
    shelf_list: [["laporan-bulanan.pdf", 1.4e6], ["mockup-beranda.png", 820e3], ["demo-lagu.mp3", 4.2e6], ["catatan.md", 12e3]].map(([name, size], i) => ({ name, size, path: `C:\\Rak\\${name}`, added: now - (i + 1) * 47 * MIN })),
    notes_open_todos: [{ noteId: "n1", noteTitle: note.title, id: "t1", text: "Tulis catatan rilis", due: day(1), owner: "Raka" }],
    notes_state: { notes: [note, { ...note, id: "n2", title: "Obrolan desain", start: now - 28 * HOUR, end: now - 27.5 * HOUR }], recording: null, working: [] },
    memory_stats: { total: 412, bytes: 2.6e6, lastIndex: now - HOUR, sources: [{ source: "notes", count: 38 }, { source: "calendar", count: 64 }, { source: "agent", count: 310 }] },
    memory_remembered: [hit("f1", "remembered", "", "Wi-Fi kantor ada di lantai dua", 2 * DAY), hit("f2", "remembered", "", "Rilis selalu hari Senin", 5 * HOUR)],
    memory_search: [hit("n1", "notes", "Rapat rilis aplikasi", "kita [[rilis]] hari Senin", 3 * HOUR), hit("c1", "calendar", "Rilis versi baru", "[[Rilis]] versi baru", DAY), hit("a1", "agent", "Claude Code · toko-online", "catatan [[rilis]] sudah ditulis", 5 * HOUR)],
    memory_journal: (a) => ({
      date: day(0), from: 0, to: 0, sources: [{ source: "notes", count: 1 }, { source: "agent", count: 1 }], ...a,
      docs: [
        { id: "d1", source: "agent", sourceId: "", title: "Claude Code · toko-online", body: "Halaman keranjang selesai, 42 tes lolos.", at: now - 2 * HOUR, meta: {} },
        { id: "d2", source: "notes", sourceId: "", title: note.title, body: note.summary, at: now - 3 * HOUR, meta: {} },
      ],
    }),
    memory_semantic_status: { enabled: true, model: "nomic-embed-text", indexed: 388, pending: 24, total: 412 },
    flow_status: {
      prefs: { enabled: true, key: "right_ctrl", keyCombo: [], edge: "bottom", mic: "", keepDays: 30, cleanup: true, defaultStyle: "natural", summaryEngine: "claude", openAtLaunch: false, voice: true, voiceOutput: "system", voiceGender: "female", muteOthers: true },
      models: { parakeet: { state: "ready" }, downloadMb: 700 }, keys: "ok", hasClaudeKey: true, mics: [{ name: "Mikrofon", default: true }], platform: "windows", autostarted: false, userName: null,
    },
    flow_history: [["Tolong kirim jadwal rapat besok pagi ya.", "Slack", 20 * MIN], ["Tambahkan tes untuk halaman keranjang.", "Code", 2 * HOUR], ["Terima kasih, laporannya sudah saya terima.", "Outlook", 26 * HOUR]].map(([text, app, ago], i) => ({ id: `e${i}`, date: now - ago, text, app, words: text.split(" ").length, seconds: 4 })),
    flow_stats: { week: stats(3120, 84), month: stats(11840, 310), all: stats(48200, 1290), daily: Array.from({ length: 14 }, (_, i) => [day(i - 13), [220, 410, 380, 90, 0, 520, 640, 300, 450, 610, 380, 720, 560, 480][i]]), apps: { Code: 5200, Slack: 3900, Outlook: 1800 }, streak: 9 },
    flow_words: { words: ["Miku", "Tauri", "Jakarta"], replacements: [{ id: "w1", from: "tipe skrip", to: "TypeScript" }] },
    flow_snippets: [{ id: "s1", trigger: "salam penutup", text: "Terima kasih, sampai jumpa besok." }],
    flow_styles: [{ id: "slack", name: "Slack", style: "natural" }, { id: "outlook", name: "Outlook", style: "polished" }],
    flow_running_apps: [{ id: "code", name: "Code" }],
    dock_list: [["Code", "code.exe", false], ["Peramban", "browser.exe", false], ["Slack", "slack.exe", true]].map(([title, exe, minimized], i) => ({ hwnd: i + 1, title, exe: `C:\\Apps\\${exe}`, icon: null, minimized })),
    mail_triage: {
      settings: { autoSort: true, autoSortSince: now - 9 * DAY, banned: ["undian", "diskon kilat"], vip: ["raka@contoh.id", "@klien.contoh"], rules: [rule] },
      journal: [
        { id: "j1", date: now - HOUR, account: "saya@contoh.id", storeId: "s", entryId: "1", sender: "Toko Contoh", subject: "Diskon kilat hari ini", action: { kind: "junk" }, reason: { kind: "banned", value: "diskon kilat" }, undone: false },
        { id: "j2", date: now - 3 * HOUR, account: "saya@contoh.id", storeId: "s", entryId: "2", sender: "Raka", subject: "Catatan rilis", action: { kind: "important" }, reason: { kind: "vip", value: "raka@contoh.id" }, undone: false },
      ],
      today: { sorted: 6, junk: 4, important: 2 }, windows: true, outlookOpen: true,
    },
  };

  // The island would open its milestone card over whatever is being shown.
  if (location.pathname === "/index.html") answers.flow_stats = null;
  window.__answers = answers;
  window.__settings = settings;
  window.__spotify = spotify;

  // What the pages keep for themselves in localStorage.
  const put = (key, value) => localStorage.setItem(key, JSON.stringify(value));
  try {
    const at = (h) => `${pad(h)}:00`;
    put("miku.calendar.events", [
      { id: 1, date: day(0), time: at(23), title: "Telepon keluarga" }, { id: 2, date: day(1), time: at(10), title: "Rapat tim" }, { id: 3, date: day(3), title: "Rilis versi baru" },
    ]);
    put("miku.tasks.manual", [
      { id: 1, title: "Rapikan halaman setelan", due: day(1), done: false, createdAt: now }, { id: 2, title: "Balas email Raka", done: false, createdAt: now },
    ]);
    const entry = (id, ago, kind, app, color, label, who, text, read) => ({ id, at: now - ago, kind, app, color, label, who, text, read });
    put("miku.notices.history", [
      entry(5, 4 * MIN, "chat", "line", "#06c755", "LINE", "Yuki", "Sampai ketemu besok!", false),
      entry(4, 22 * MIN, "agent", "integration_claude", "#ff7f50", "Claude Code", "toko-online", "Halaman keranjang selesai", false),
      entry(3, 2 * HOUR, "chat", "discord", "#5865f2", "Discord", "#umum", "Build baru sudah naik", true),
      entry(2, 26 * HOUR, "pc", "pc", "#7a8496", "Kalender", "Rapat tim", "Mulai 10 menit lagi", true),
    ]);
    localStorage.setItem("miku.welcome.shown", "1");
  } catch {
    // about:blank has no storage; the real page that follows does.
  }

  const listeners = new Map();
  let callbacks = 0;
  window.__emit = (event, payload) => (listeners.get(event) ?? []).forEach((fn) => fn({ event, id: 0, payload }));
  window.__listening = (event) => listeners.has(event);
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    transformCallback(fn) {
      window[`_${++callbacks}`] = fn;
      return callbacks;
    },
    async invoke(cmd, args) {
      if (cmd === "plugin:event|listen") {
        listeners.set(args.event, [...(listeners.get(args.event) ?? []), window[`_${args.handler}`]]);
        return callbacks;
      }
      const a = answers[cmd];
      return structuredClone((typeof a === "function" ? a(args) : a) ?? null);
    },
    metadata: { currentWindow: { label: "hub" }, currentWebview: { label: "hub", windowLabel: "hub" } },
  };

  // The island's own feed: an agent at work, a song, a meeting ahead.
  if (location.pathname === "/index.html") setTimeout(() => {
    const cwd = "D:\\Proyek\\toko-online";
    const hook = (e) => window.__emit("hook", { session_id: "s1", cwd, ...e });
    hook({ hook_event_name: "UserPromptSubmit", prompt: "Selesaikan halaman keranjang" });
    hook({ hook_event_name: "PreToolUse", tool_name: "TodoWrite", tool_input: { todos: [{ content: "Buat halaman keranjang", status: "completed" }, { content: "Tulis tes", status: "in_progress" }, { content: "Perbarui dokumentasi", status: "pending" }] } });
    hook({ hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: `${cwd}\\src\\cart.ts`, old_string: "a", new_string: "b" } });
    hook({ hook_event_name: "PostToolUse", tool_name: "Edit", miku_output_tail: "42 tes lolos" });
    hook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "npm test" } });
    // The Agents page lists the agents that are not declared pills.
    for (const e of [
      { hook_event_name: "UserPromptSubmit", prompt: "Rapikan halaman blog" },
      { hook_event_name: "PreToolUse", tool_name: "TodoWrite", tool_input: { todos: [{ content: "Baca tema lama", status: "completed" }, { content: "Ganti tata letak", status: "in_progress" }, { content: "Tulis tes", status: "pending" }] } },
      { hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: "src\\layout.ts" } },
      { hook_event_name: "PostToolUse", tool_name: "Edit", miku_output_tail: "18 tes lolos" },
      { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "npm run build" } },
    ]) hook({ session_id: "s2", cwd: "D:\\Proyek\\blog", miku_agent: "codex", ...e });
    window.__emit("spotify", { ...spotify, positionAt: Date.now() });
    window.__emit("spotify-artwork", { artUrl: "sample-art", dataUrl: art });
    window.__state.integrations.integration_calcom = { data: { bookings: [{ start: new Date(now + 95 * MIN).toISOString(), title: "Demo produk dengan klien" }] }, error: null, loaded: true, configured: true };
  }, 1500);
  if (location.pathname === "/lyrics.html") setTimeout(() => {
    window.__emit("lyrics-visible", true);
    window.__emit("spotify", { ...spotify, positionAt: Date.now() });
    window.__emit("spotify-artwork", { artUrl: "sample-art", dataUrl: art });
  }, 600);
})();
