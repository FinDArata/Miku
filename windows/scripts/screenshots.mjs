// Photographs every screen of the app for docs/screenshots/index.html.
//
//   node scripts/screenshots.mjs            all of them
//   node scripts/screenshots.mjs hub-mail,dock   only the names that contain one of these
//
// The pages are the real ones, served by vite and opened in a headless Edge or
// Chrome (MIKU_CHROME overrides the path). Rust is replaced by the sample
// answers of screenshots-mock.js, so nothing personal is ever in a picture.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createServer } from "vite";

const here = dirname(fileURLToPath(import.meta.url));
const OUT = join(here, "../../docs/screenshots/img");
const MOCK = readFileSync(join(here, "screenshots-mock.js"), "utf8");
const only = (process.argv[2] ?? "").split(",");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browserPath = [
  process.env.MIKU_CHROME,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].find((p) => p && existsSync(p));
if (!browserPath) throw new Error("No Chrome or Edge found. Set MIKU_CHROME to the browser's path.");

/** A desktop behind the windows that are see-through in the app. */
const WALL = "html{background:linear-gradient(150deg,#26384a,#4d6f80 55%,#7d93a0) !important}body{background:transparent !important}";

/** Opens the deck on a page. */
const deck = (page) => `__island.alert("overview"); __island.setPinned(true); await new Promise(r => setTimeout(r, 900));
  [...document.querySelectorAll("#island button")].find(b => b.textContent.trim() === "${page[0].toUpperCase() + page.slice(1)}" || b.textContent.trim() === "${page.toUpperCase()}").click()`;
const view = (name) => `__island.alert("${name}"); __island.setPinned(true)`;
/** Opens a page of the Miku window, once the window listens; fails if it did not open. */
const hub = (page) => `for (let i = 0; i < 200 && !__listening("hub-page"); i++) await new Promise(r => setTimeout(r, 50));
  __emit("hub-page", "${page}");
  await new Promise(r => setTimeout(r, 900));
  if (document.querySelector(".hub-page")?.dataset.openTab !== "${page}") throw new Error("the page did not open")`;
const hook = (e) => `__emit("hook", ${JSON.stringify(e)})`;
const hidden = "__island.fsm.forceHidden(); await new Promise(r => setTimeout(r, 400))";
const LONG = "npm run build && npm test -- --reporter=dot && node scripts/buat-laporan.mjs --masuk ./hasil/tes --keluar ./laporan/keranjang.html --judul \"Laporan halaman keranjang\" && node scripts/kirim-laporan.mjs --berkas ./laporan/keranjang.html --tujuan ./arsip/2026/desember --timpa && rm -rf ./hasil/tes ./hasil/sementara";
const ask = (command) => hook({ hook_event_name: "PermissionRequest", request_id: "r1", session_id: "s1", cwd: "D:\\Proyek\\toko-online", tool_name: "Bash", tool_input: { command } });
const press = (label) => `await new Promise(r => setTimeout(r, 900)); [...document.querySelectorAll(".nt-card button")].find(b => b.textContent === "${label}").click()`;
const pill = (state) => `__emit("pill-visible", true); __emit("pill-state", { phase: "idle", edge: "bottom", key: "right_ctrl", noteStartedAt: null, announcement: null, enabled: true, voice: null, ...(${state}) }); __emit("pill-bands", [.3,.6,.9,.7,1,.6,.8,.5,.3])`;

const ISLAND = { url: "/index.html", w: 760, h: 344, css: WALL, boot: 5200, fit: "#island, .nt-card.on, .nt-card.on *, .nt-flag.on" };
const HUB = { url: "/settings.html", w: 1100, h: 720, boot: 300, grow: ".hub-scroll" };
const PILL = { url: "/pill.html", w: 420, h: 76, css: WALL, boot: 700 };

/** The lyrics on the island, the song playing. */
const RIBBON = { ...ISLAND, before: "window.__placement = 'island'" };
const SING = "__island.fsm.forcePetit(); await new Promise(r => setTimeout(r, 600)); __emit('spotify', { ...__spotify, positionAt: Date.now() - 2000 }); await new Promise(r => setTimeout(r, 2500)); __island.reveal(); await new Promise(r => setTimeout(r, 900))";
const POINT = "__island.onCursor(380, 16); await new Promise(r => setTimeout(r, 900))";
const TOAST = `__emit("pc-notification", { app: "pc", name: "Pemutar Contoh", title: "Pemutar Contoh", body: "Unduhan selesai" })`;
/** The floating card stripped to the sung words, on a plain wallpaper. */
const CLEAR = (wall) => ({ url: "/lyrics.html", w: 420, h: 110, css: `html{background:${wall} !important}body{background:transparent !important}`, boot: 3500, run: `__emit("settings-changed", { ...__settings, lyricsTransparent: true, lyricsShowMiku: false, lyricsShowCover: false, lyricsFontSize: 22 })`, wait: 1500 });

// Change lyrics: opened by the event Rust sends.
const FINDER = (extra = {}) => ({ url: "/lyrics-find.html", w: 1040, h: 720, boot: 2500, run: `__emit("finder-shown", true)`, wait: 1800, ...extra });
const DRESSED = (mikuVariant) => FINDER({ run: `__emit("settings-changed", { ...__settings, mikuVariant: "${mikuVariant}" }); __emit("finder-shown", true)` });

const shots = [
  { name: "finder-results", ...FINDER() },
  { name: "finder-small", ...FINDER({ w: 760, h: 560 }) },
  { name: "finder-snow", ...DRESSED("snow") },
  { name: "finder-sakura", ...DRESSED("sakura") },
  { name: "finder-empty", ...FINDER({ before: "window.__finder = 'empty'" }) },
  { name: "finder-offline", ...FINDER({ before: "window.__finder = 'offline'" }) },
  { name: "finder-covers-off", ...FINDER({ before: "window.__finder = 'covers-off'" }) },
  { name: "island-lyrics-hover", ...RIBBON, run: `${SING}; ${POINT}` },
  { name: "island-lyrics-news", ...RIBBON, run: `${SING}; ${TOAST}` },
  { name: "island-lyrics-back", ...RIBBON, run: `${SING}; ${TOAST}; await new Promise(r => setTimeout(r, 1200)); __island.notices.close()` },
  ...["snow", "sakura"].map((v) => ({ name: `island-lyrics-${v}`, ...ISLAND, before: `window.__placement = 'island'; window.__variant = "${v}"`, run: SING })),
  // Windows' animation effects off: Miku still moves (three moments of each).
  ...[0, 1, 2].flatMap((i) => [
    { name: `motion-toast-${i}`, ...ISLAND, reduced: true, run: `__island.fsm.forceHidden(); ${TOAST}`, wait: 500 + i * 450 },
    { name: `motion-ribbon-${i}`, ...RIBBON, reduced: true, run: `${SING}; await new Promise(r => setTimeout(r, ${i * 570}))`, wait: 100 },
  ]),
  { name: "lyrics-clear-dark", ...CLEAR("#0e1116") },
  { name: "lyrics-clear-light", ...CLEAR("#ffffff") },
  // The island: each one in a page of its own, so no card leaks into the next.
  { name: "island-greeting", ...ISLAND, boot: 2600 },
  { name: "island-closed", ...ISLAND, run: "__island.fsm.forceHidden()" },
  { name: "island-lyrics", ...ISLAND, before: "window.__placement = 'island'", run: "__island.fsm.forcePetit(); await new Promise(r => setTimeout(r, 600)); __emit('spotify', { ...__spotify, positionAt: Date.now() }); await new Promise(r => setTimeout(r, 2500)); __island.reveal()", wait: 1200 },
  ...["today", "agents", "calendar", "notif", "focus", "music", "weather", "pc", "meeting", "shelf"].map((p) => ({
    name: `deck-${p}`, ...ISLAND, run: deck(p), wait: 2200,
  })),
  { name: "deck-catch", ...ISLAND, run: `(await import("/src/views/deck.ts")).openDeckOn("shelf"); (await import("/src/views/catch.ts")).Catch.hover(2); __state.fileDragOver = true; __island.alert("overview"); __island.setPinned(true)` },
  { name: "card-finished", ...ISLAND, run: `__island.fsm.forceHidden(); ${hook({ hook_event_name: "Stop", session_id: "s1", cwd: "D:\\Proyek\\toko-online", last_assistant_message: "Halaman keranjang selesai, 42 tes lolos." })}` },
  { name: "card-failed", ...ISLAND, run: `__island.fsm.forceHidden(); ${hook({ hook_event_name: "StopFailure", session_id: "s1", cwd: "D:\\Proyek\\toko-online", error: "rate_limit" })}` },
  { name: "card-break", ...ISLAND, run: `__island.fsm.forceHidden(); __island.ritual({ kind: "break", minutes: 90 })` },
  { name: "view-update", ...ISLAND, run: `const u = (await import("/src/island/update.ts")).Updates; u.status = __sampleUpdate; ${view("update")}` },
  { name: "card-approval", ...ISLAND, run: hook({ hook_event_name: "PermissionRequest", request_id: "r1", session_id: "s1", cwd: "D:\\Proyek\\toko-online", tool_name: "Bash", tool_input: { command: "npm run build && npm test" } }) },
  { name: "card-approval-long", ...ISLAND, h: 440, run: ask(LONG), wait: 1500 },
  { name: "card-approval-open", ...ISLAND, h: 440, run: `${ask(LONG)}; ${press("Lihat semua")}`, wait: 1500 },
  { name: "card-approval-sakura", ...ISLAND, before: `window.__variant = "sakura"`, run: ask("npm run build && npm test"), wait: 1500 },
  { name: "card-approval-snow", ...ISLAND, before: `window.__variant = "snow"`, run: ask("npm run build && npm test"), wait: 1500 },
  { name: "card-later", ...ISLAND, run: `${hidden}; ${ask("npm test")}; ${press("Nanti")}`, wait: 1500 },
  { name: "card-calendar", ...ISLAND, run: `${hidden}; __island.notices.soon({ title: "Rapat tim", time: "10.00", minutes: 5, joinUrl: "https://example.com/rapat" })`, wait: 1500 },
  { name: "card-gmail", ...ISLAND, run: `${hidden}; __emit("gmail-new", { count: 3, mail: { from: "Bu Sari", subject: "Revisi jadwal minggu depan" } })`, wait: 2500 },
  { name: "card-reply", ...ISLAND, run: `${hidden}; const w = (await import("/src/core/whatsapp.ts")).WhatsApp; w.view.conversations = [{ id: "c1", name: "Teman Contoh", unread: 1, lastActivity: 1, isGroup: false, messages: [] }]; __island.notify(); ${press("Balas")}`, wait: 2500 },
  { name: "card-update", ...ISLAND, run: `${hidden}; const u = (await import("/src/island/update.ts")).Updates; u.status = __sampleUpdate; __island.notices.update()`, wait: 1500 },
  { name: "card-queue", ...ISLAND, run: `${hidden}; __emit("pc-notification", { app: "line", title: "Yuki", body: "Besok jadi kumpul jam tujuh? Kalau jadi, tolong bawa kabel panjang sama speaker kecil yang kemarin ya", target: null }); await new Promise(r => setTimeout(r, 800)); __emit("pc-notification", { app: "Miku", title: "Agen selesai", body: "Selesai jam 10.00" })`, wait: 2500 },
  { name: "card-question", ...ISLAND, run: hook({ hook_event_name: "PermissionRequest", request_id: "q1", session_id: "s1", cwd: "D:\\Proyek\\toko-online", tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Database mana yang mau dipakai?", header: "Database", multiSelect: false, options: [{ label: "PostgreSQL", description: "Relasional" }, { label: "SQLite", description: "Satu file" }, { label: "MySQL", description: "Relasional" }] }] } }) },
  { name: "card-chat", ...ISLAND, run: `__island.fsm.forceHidden(); __emit("pc-notification", { app: "line", title: "Yuki", body: "明日のライブ、楽しみだね！", target: null })`, wait: 3500 },
  { name: "card-toast", ...ISLAND, run: `__island.fsm.forceHidden(); __emit("pc-notification", { app: "pc", name: "Kalender", title: "Rapat tim", body: "Mulai 10 menit lagi", target: null })` },
  { name: "card-whatsnew", ...ISLAND, run: `__island.fsm.forceHidden(); const f = await import("/src/whats-new/whats-new.json"); __island.whatsNew(f.default.releases[0], () => {})` },
  { name: "card-welcome", ...ISLAND, run: "__island.fsm.forceHidden(); __island.welcome()" },
  { name: "card-briefing", ...ISLAND, run: "__island.fsm.forceHidden(); __island.briefing()" },

  // The Miku window, page by page, grown to the page's whole length.
  // Settings' parts are asked for by an old id or an anchor, as a saved link would.
  ...["wardrobe", "dictation", "words", "styles", "voice", "insights", "notes", "remember", "routines", "agents", "pills",
    "mail",
    "general", "islandSettings", "general.sound", "general.lyrics", "settingsView", "chat", "shortcuts", "flow.privacy",
  ].map((p) => ({ name: `hub-${p}`, ...HUB, run: hub(p), wait: 600 })),
  { name: "hub-snippets", ...HUB, run: `${hub("words")}; [...document.querySelectorAll(".hub-page button")].find(b => b.textContent.trim() === "Cuplikan").click()` },
  { name: "hub-menu", ...HUB, grow: undefined, run: "return 1", wait: 2500 },
  // The smallest window the app allows.
  { name: "hub-menu-min", ...HUB, w: 820, h: 560, grow: undefined, run: "return 1", wait: 2500 },
  ...["dictation", "general.lyrics", "agents"].map((p) => ({ name: `hub-${p}-min`, ...HUB, w: 820, h: 560, grow: undefined, run: hub(p), wait: 900 })),
  ...["classic", "snow", "sakura"].map((v) => ({ name: `skin-${v}`, ...HUB, boot: 2000, grow: null, before: `window.__variant = "${v}"` })),

  // The small windows.
  { name: "pill-rest", ...PILL, run: pill("{}") },
  { name: "pill-listening", ...PILL, run: pill(`{ phase: "listening" }`) },
  { name: "pill-note", ...PILL, run: pill("{ noteStartedAt: Date.now() - 754000 }") },
  { name: "pill-voice", ...PILL, h: 130, run: pill(`{ voice: { phase: "speaking", heard: "Besok ada jadwal apa?", answer: "Besok ada rapat tim jam 10 pagi." } }`) },
  { name: "lyrics", url: "/lyrics.html", w: 420, h: 160, css: WALL, boot: 3500 },
  { name: "dock", url: "/dock.html", w: 760, h: 60, css: WALL, boot: 900 },
  { name: "desktop-miku", url: "/mochi.html", w: 420, h: 130, css: `${WALL}#mochi{left:150px !important;top:5px !important}`, boot: 900, run: `__emit("desktop-mochi-state", { state: "idle", outfit: "none", variant: "classic", soundEnabled: false, soundVolume: 0, paused: false, dancing: false }); __emit("desktop-visible", true)` },
  { name: "poses", url: "/chibi.html?size=170", w: 980, h: 720, boot: 900, full: true, css: "body{background:#0e0f11 !important;color:#f5f6f8 !important}figure{background:#141518 !important}" },
];

// ── Driving the browser ───────────────────────────────────────────────────────

const vite = await createServer({ root: join(here, ".."), logLevel: "error", server: { port: 5790, strictPort: false } });
await vite.listen();
const base = `http://127.0.0.1:${vite.httpServer.address().port}`;
const profile = mkdtempSync(join(tmpdir(), "miku-shots-"));
const chrome = spawn(browserPath, [
  "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
  "--no-first-run", "--no-default-browser-check", "--hide-scrollbars", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows", "--disable-background-timer-throttling",
  "--mute-audio", "--lang=id", "about:blank",
], { stdio: ["ignore", "ignore", "pipe"] });

const wsUrl = await new Promise((resolve, reject) => {
  let text = "";
  chrome.stderr.on("data", (b) => {
    text += b;
    const m = text.match(/DevTools listening on (\S+)/);
    if (m) resolve(m[1]);
  });
  chrome.on("exit", () => reject(new Error(`the browser stopped: ${text}`)));
  setTimeout(() => reject(new Error("the browser did not start in time")), 30_000);
});
const ws = new WebSocket(wsUrl);
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let id = 0;
const waiting = new Map();
const problems = [];
/** Which shot each browser session belongs to, for the errors. */
const nameOf = new Map();
ws.addEventListener("message", (e) => {
  const m = JSON.parse(e.data);
  if (m.id) {
    const p = waiting.get(m.id);
    waiting.delete(m.id);
    m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
  } else if (m.method === "Runtime.exceptionThrown") {
    problems.push(`${nameOf.get(m.sessionId)}: ${m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text}`);
  }
});
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  waiting.set(++id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params, sessionId }));
});

mkdirSync(OUT, { recursive: true });
try {
  const queue = shots.filter((x) => only.some((o) => x.name.includes(o)));
  const shoot = async (s) => {
    // A context each: localStorage starts empty every time.
    const { browserContextId } = await send("Target.createBrowserContext");
    const { targetId } = await send("Target.createTarget", { url: "about:blank", browserContextId });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    nameOf.set(sessionId, s.name);
    const cdp = (method, params) => send(method, params, sessionId);
    const evaluate = async (body) => {
      const r = await cdp("Runtime.evaluate", { expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) problems.push(`${s.name}: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
      return r.result.value;
    };
    const size = (h) => cdp("Emulation.setDeviceMetricsOverride", { width: s.w, height: h, deviceScaleFactor: 2, mobile: false });
    await cdp("Page.enable");
    if (s.reduced) await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await cdp("Runtime.enable");
    await size(s.h);
    await cdp("Emulation.setFocusEmulationEnabled", { enabled: true });
    await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `${s.before ?? ""};\n${MOCK}` });
    await cdp("Page.navigate", { url: base + s.url });
    await sleep(s.boot);
    // The skin the sample settings ask for, as after any change in Settings.
    await evaluate(`__emit("settings-changed", __settings)`);
    if (s.css) await evaluate(`const e = document.createElement("style"); e.textContent = ${JSON.stringify(s.css)}; document.head.append(e)`);
    if (s.run) {
      await evaluate(s.run);
      await sleep(s.wait ?? 1400);
    }
    // The card's spring must be at rest, however busy the machine is.
    if (s.fit) await evaluate(`let last = "", still = 0;
      for (let i = 0; i < 60 && still < 5; i++) {
        await new Promise(r => setTimeout(r, 100));
        const b = document.querySelector("#island").getBoundingClientRect(), now = b.width + "|" + b.height;
        still = now === last ? still + 1 : 0; last = now;
      }`);
    if (s.grow || s.full) {
      const extra = await evaluate(s.full
        ? "return document.documentElement.scrollHeight - innerHeight"
        : `const e = document.querySelector("${s.grow}"); return e.scrollHeight - e.clientHeight`);
      if (extra > 0) {
        await size(s.h + extra);
        await sleep(700);
      }
    }
    // Miku is painted on canvases: none on screen may still be blank
    // (the menu's backdrop aside: its weather layer is empty on a calm day).
    if (s.url === HUB.url) await evaluate(`const blank = () => [...document.querySelectorAll("canvas:not(.hub-menu-bg)")].filter(c => {
        const b = c.getBoundingClientRect();
        if (b.width < 30 || b.bottom < 0 || b.top > innerHeight || !c.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || !c.width || !c.height) return false;
        const probe = new OffscreenCanvas(32, 32).getContext("2d");
        probe.drawImage(c, 0, 0, 32, 32);
        return !probe.getImageData(0, 0, 32, 32).data.some(Boolean);
      });
      for (let i = 0; i < 60 && blank().length; i++) await new Promise(r => setTimeout(r, 100));
      if (blank().length) throw new Error(blank().length + " blank canvas(es): " + blank().map(c => c.className || c.parentElement.className).join(", "))`);
    // An island card fills a part of its window: cut the empty desktop under it.
    const bottom = s.fit && await evaluate(`return Math.max(...[...document.querySelectorAll("${s.fit}")].map(e => e.getBoundingClientRect().bottom))`);
    const clip = bottom ? { x: 0, y: 0, width: s.w, height: Math.min(s.h, Math.max(230, Math.ceil(bottom) + 24)), scale: 1 } : undefined;
    const { data } = await cdp("Page.captureScreenshot", { format: "webp", quality: 88, clip });
    writeFileSync(join(OUT, `${s.name}.webp`), Buffer.from(data, "base64"));
    console.log(s.name);
    await send("Target.disposeBrowserContext", { browserContextId });
  };
  // Vite compiles on the first visit and may reload the page then: visit each
  // page once before the pictures count.
  await Promise.all([...new Set(queue.map((s) => s.url))].map(async (url) => {
    const { targetId } = await send("Target.createTarget", { url: base + url });
    await sleep(6000);
    await send("Target.closeTarget", { targetId });
  }));
  // Mostly waiting for animations to settle: a few at a time.
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let s = queue.shift(); s; s = queue.shift()) await shoot(s);
  }));
} finally {
  await send("Browser.close").catch(() => {});
  ws.close();
  await vite.close();
  await sleep(500);
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {
    // The browser may still hold a file for a moment: the temp folder keeps it.
  }
}
if (problems.length) {
  console.error(`\n${problems.length} problem(s):\n${[...new Set(problems)].join("\n")}`);
  process.exitCode = 1;
}
