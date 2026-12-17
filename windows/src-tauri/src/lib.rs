// Miku for Windows — app wiring and the commands the island calls.

mod agent_hooks;
mod agents;
mod chat;
mod claude;
mod claude_code;
mod cli_relay;
mod codex_plan;
mod config_file;
mod desktop;
mod dock;
mod files;
mod flow;
mod gmail;
mod github;
mod handoff;
mod hooks;
mod i18n;
mod ics;
mod identity;
mod integrations;
mod island;
mod local_chat;
mod log;
mod lyrics;
mod mail;
mod memory;
mod music;
mod net;
mod notes;
mod openai_compat;
#[cfg(windows)]
mod pc_notifications;
mod pipe;
mod platform;
#[cfg(target_os = "linux")]
mod portal;
mod recap;
mod routines;
mod secrets;
mod session_window;
mod settings;
mod shortcuts;
mod sounds;
mod speech;
mod spotify;
mod stage;
mod system_health;
mod tray;
mod update;
mod voice;
#[cfg(windows)]
mod webview_drop;
mod widgets;
mod whatsapp;

use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_autostart::{ManagerExt, MacosLauncher};

use chat::{Chat, ChatContext, ChatReply, ModelInfo};
use files::DroppedFile;
use hooks::{HookPreview, HookStatus};
use island::{PollGate, ScreenInfo};
use pipe::Pending;
use settings::Settings;

pub struct Shared {
    pub settings: Mutex<Settings>,
    pub gate: Arc<PollGate>,
    /// Last heartbeat of the island's page, in ms (content watch, island.rs).
    pub island_seen: AtomicU64,
    /// Last heartbeat of the hub's page, in ms.
    pub hub_seen: AtomicU64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootInfo {
    settings: Settings,
    screen: ScreenInfo,
    version: String,
    hook_path: String,
    /// False where the OS has no global cursor (Wayland): the page then reports
    /// the cursor from its own mouse events.
    cursor_poll: bool,
}

/// The island's and the hub's pages report they are alive (content watch,
/// island.rs): a page gone silent is destroyed and rebuilt.
#[tauri::command]
fn island_heartbeat(shared: State<Shared>) {
    shared
        .island_seen
        .store(flow::store::now_ms(), Ordering::Relaxed);
}

#[tauri::command]
fn hub_heartbeat(shared: State<Shared>) {
    shared
        .hub_seen
        .store(flow::store::now_ms(), Ordering::Relaxed);
}

#[tauri::command]
fn boot(app: AppHandle, shared: State<Shared>) -> BootInfo {
    let mut settings = shared.settings.lock().unwrap_or_else(PoisonError::into_inner).clone();
    // The real state of ~/.claude/settings.json wins over whatever we stored.
    let hooks_status = hooks::status();
    settings.hooks_installed = hooks_status.installed;
    settings.plan_relay_installed = hooks_status.plan_relay_installed;
    let screen = island::screen_info(&app, &settings.screen);
    BootInfo {
        settings,
        screen,
        version: env!("CARGO_PKG_VERSION").to_string(),
        hook_path: settings::hook_exe_path().to_string_lossy().to_string(),
        cursor_poll: platform::CURSOR_POLL,
    }
}

#[tauri::command]
fn save_settings(app: AppHandle, shared: State<Shared>, settings: Settings) {
    let (settings, screen_changed, autostart_changed, shortcuts_changed) = {
        let mut current = shared.settings.lock().unwrap_or_else(PoisonError::into_inner);
        let screen_changed = current.screen != settings.screen;
        let autostart_changed = current.autostart != settings.autostart;
        let shortcuts_changed = current.shortcuts != settings.shortcuts;
        // Where Mochi sits on the desktop is desktop.rs's to say, not a webview's.
        let mut settings = settings.clone();
        // A routine that would misbehave on a clock tick (hand-edited file, a
        // stale shape) never reaches the scheduler or the event handler.
        settings.routines.retain(|routine| routines::validate(routine).is_ok());
        settings.desktop_mochi = current.desktop_mochi.clone();
        // The lyrics overlay's switch and spot are lyrics.rs's, same reason.
        settings.lyrics = current.lyrics.clone();
        *current = settings;
        (current.clone(), screen_changed, autostart_changed, shortcuts_changed)
    };
    // The file is written a moment later (settings::save_soon): a slider or a
    // switch flipped twice in a second costs one write, not two. What the rest
    // of the app reads is already in `shared.settings`.
    memory::init().set_sources(&settings.memory_sources);
    settings::save_soon(&app);
    if autostart_changed {
        let manager = app.autolaunch();
        let result = if settings.autostart { manager.enable() } else { manager.disable() };
        if let Err(err) = result {
            eprintln!("[kanon] autostart: {err}");
        }
    }
    if screen_changed {
        let collapsed = shared.gate.collapsed.load(Ordering::Relaxed);
        let size = *shared.gate.collapsed_size.lock().unwrap_or_else(PoisonError::into_inner);
        island::apply_geometry(&app, &settings.screen, collapsed.then_some(size));
    }
    integrations::settings_saved(&app, &settings.active_integrations);
    spotify::sync(&app, &settings.active_integrations);
    system_health::sync(&app, &settings.active_integrations);
    whatsapp::sync(&settings.active_integrations);
    if shortcuts_changed {
        shortcuts::apply(&app, &settings.shortcuts);
    }
    if i18n::set_picked(&settings.language) {
        language_changed(&app);
    }
    // Keep the other window in step (island ⇄ settings window).
    let _ = app.emit("settings-changed", settings);
}

/// A skin being tried on in the wardrobe (a hovered swatch): every window
/// repaints with it, and `None` puts the saved one back. Nothing is written —
/// the click that keeps a skin goes through save_settings as usual.
#[tauri::command]
fn emit_skin_preview(app: AppHandle, variant: Option<String>) {
    // Only the three the app knows: a page cannot make the windows paint
    // something the skin table has never heard of.
    let variant = variant.filter(|v| matches!(v.as_str(), "classic" | "snow" | "sakura"));
    let _ = app.emit("skin-preview", variant);
}

/// The island reports the system's languages at launch, for "System" in
/// Settings → Language (WebView2 and WebKitGTK know them best).
#[tauri::command]
fn set_system_languages(app: AppHandle, languages: Vec<String>) {
    if i18n::set_system(languages) {
        language_changed(&app);
    }
}

/// Whether the lyrics overlay is on, as settings.json has it. Read at launch
/// to know whether the Music pill must be declared before anything plays.
fn lyrics_on(app: &AppHandle) -> bool {
    app.try_state::<Shared>()
        .is_some_and(|s| s.settings.lock().unwrap_or_else(PoisonError::into_inner).lyrics.shown)
}

/// What Rust labels itself follows the new language: the tray menu and the
/// settings window's title. The webviews switch on their own.
fn language_changed(app: &AppHandle) {
    tray::retitle(app);
    if let Some(window) = app.get_webview_window(HUB_LABEL) {
        let _ = window.set_title("Miku");
    }
}

/// Hidden island → shrink the window to the invisible wake strip and park the
/// cursor poll; anything else → full panel and 60 Hz polling.
#[tauri::command]
fn set_collapsed(app: AppHandle, shared: State<Shared>, collapsed: bool, width: Option<f64>, height: Option<f64>) {
    let pref = shared.settings.lock().unwrap_or_else(PoisonError::into_inner).screen.clone();
    shared.gate.collapsed.store(collapsed, Ordering::Relaxed);
    // An older page sends no size: the wake strip, as before.
    let size = island::clamp_collapsed((width.unwrap_or(island::STRIP_W), height.unwrap_or(island::STRIP_H)));
    *shared.gate.collapsed_size.lock().unwrap_or_else(PoisonError::into_inner) = size;
    // The poll stops first: a tick of it after this could make the closed
    // island click-through again (see spawn_cursor_poll).
    if collapsed {
        shared.gate.set_active(false);
    }
    island::apply_geometry(&app, &pref, collapsed.then_some(size));
    // The closed island must always take the mouse, and a resize invalidates the flag.
    island::refresh_click_through(&app, &shared.gate);
    shared.gate.set_active(!collapsed);
    platform::set_pointer_watch(!collapsed);
}

/// The front end pushes the island shape; Rust decides click-through from it.
#[tauri::command]
fn set_island_rect(app: AppHandle, shared: State<Shared>, x: f64, y: f64, width: f64, height: f64, viewport_width: f64, viewport_height: f64) {
    shared.gate.set_rect(island::IslandRect {
        x,
        y,
        w: width,
        h: height,
        vw: viewport_width,
        vh: viewport_height,
    });
    // Without the cursor poll the input region is the click-through: it follows the island.
    if !platform::CURSOR_POLL {
        island::refresh_click_through(&app, &shared.gate);
    } else if shared.gate.collapsed.load(Ordering::Relaxed) {
        // Folded, the parked poll gives the new shape its effect on the next
        // glance (four times a second). A card or the sign that just appeared
        // must not wait for it.
        island::wake_if_hovered(&app, &shared.gate);
    }
}

#[tauri::command]
fn focus_window(app: AppHandle, focused: bool) {
    let Some(win) = island::window(&app) else { return };
    platform::set_activating(&win, focused);
    if focused {
        platform::bring_to_foreground(&win);
    }
}

#[tauri::command]
fn reposition(app: AppHandle, shared: State<Shared>) {
    let pref = shared.settings.lock().unwrap_or_else(PoisonError::into_inner).screen.clone();
    let collapsed = shared.gate.collapsed.load(Ordering::Relaxed);
    let size = *shared.gate.collapsed_size.lock().unwrap_or_else(PoisonError::into_inner);
    island::apply_geometry(&app, &pref, collapsed.then_some(size));
}

/// The panel is laid out in CSS px against the window's own scale. If the webview
/// reports a different devicePixelRatio (it ends up bigger than the window and gets
/// cut), correct its zoom so one CSS px is one logical px again.
#[tauri::command]
fn fit_zoom(app: AppHandle, dpr: f64) -> bool {
    let Some(win) = island::window(&app) else { return false };
    let scale = win.scale_factor().unwrap_or(1.0);
    static ZOOM: std::sync::Mutex<f64> = std::sync::Mutex::new(1.0);
    let mut zoom = ZOOM.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(new_zoom) = island::calculate_zoom_correction(*zoom, scale, dpr) {
        *zoom = new_zoom;
        log::line(format!("webview dpr {dpr} != window scale {scale} — setting zoom {new_zoom:.3}"));
        let _ = win.set_zoom(new_zoom);
        true
    } else {
        false
    }
}


/// The displays the island can be pinned to, for Settings.
#[tauri::command]
fn list_monitors(app: AppHandle) -> Vec<island::MonitorChoice> {
    island::monitor_choices(&app)
}

#[tauri::command]
fn open_url(url: String) {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return;
    }
    platform::open_url(&url);
}

/// The address a message card opens: the app itself, or where the app said
/// its toast leads — a chat of its own, when it wrote one in the toast's
/// launch attribute. Discord writes none today (its Windows toast is built
/// without a launch), so it opens as a whole; when it or another source says
/// a discord.com address, it becomes the `discord://app/open#<route>` form
/// the app's own deep links use. A launch naming another scheme is not ours
/// to follow. Unknown apps open nothing.
fn chat_deep_link(app: &str, said: &str) -> Option<String> {
    match app {
        "discord" if said.starts_with("discord://") => Some(said.to_string()),
        "discord" if said.starts_with("https://discord.com/") => {
            Some(format!("discord://app/open#{}", &said["https://discord.com".len()..]))
        }
        "discord" => Some("discord://".to_string()),
        "line" if said.starts_with("line://") => Some(said.to_string()),
        "line" => Some("line://".to_string()),
        _ => None,
    }
}

/// Opens LINE or Discord (their own link schemes), for the island's message
/// cards. First a place the app itself wrote in its toast's launch attribute
/// — where a click on the toast was said to lead, e.g. a chat of its own; no
/// URL comes from the page. When it named none, the app's own toast — the one
/// the card was built from — is pressed instead: the same activation a click
/// on it performs, which opens the chat it was shown for. When even that is
/// not possible, the app opens as a whole.
#[tauri::command]
fn open_chat_app(app: String, target: Option<String>, title: Option<String>) {
    let said = target.map(|t| t.trim().to_string()).unwrap_or_default();
    if let Some(url) = chat_deep_link(&app, &said) {
        platform::open_url(&url);
        return;
    }
    let title = title.as_deref().map(str::trim).filter(|t| !t.is_empty());
    if title.is_some_and(|t| platform::press_native_toast(t)) {
        return;
    }
    if let Some(url) = chat_deep_link(&app, "") {
        platform::open_url(&url);
    }
}

/// Opens a GitLab link only when it belongs to the configured instance. This
/// also covers self-hosted installations without exposing their token.
#[tauri::command]
fn open_gitlab_url(url: String) {
    let base = secrets::get("gitlab-url").unwrap_or_else(|| "https://gitlab.com".into());
    let (Ok(target), Ok(instance)) = (reqwest::Url::parse(&url), reqwest::Url::parse(base.trim())) else { return };
    if is_forge_instance_url(&target, &instance) {
        open_url(url);
    }
}

fn is_forge_instance_url(target: &reqwest::Url, instance: &reqwest::Url) -> bool {
    if !matches!(target.scheme(), "http" | "https")
        || target.scheme() != instance.scheme()
        || target.host_str() != instance.host_str()
        || target.port_or_known_default() != instance.port_or_known_default()
    {
        return false;
    }
    let base = instance.path().trim_end_matches('/');
    base.is_empty() || target.path() == base || target.path().starts_with(&format!("{base}/"))
}

/// The configured Gitea address is a credential-store value, so the island
/// asks Rust to open it instead of ever receiving it.
#[tauri::command]
fn open_gitea() {
    if let Some(url) = secrets::get("gitea-url") {
        open_url(url);
    }
}

#[tauri::command]
fn open_gitea_url(url: String) {
    let (Ok(target), Some(base)) = (reqwest::Url::parse(&url), secrets::get("gitea-url")) else { return };
    let Ok(instance) = reqwest::Url::parse(&base) else { return };
    if is_forge_instance_url(&target, &instance) {
        open_url(url);
    }
}

/// "Open terminal" opens the working folder in VS Code when `code` is on PATH,
/// and falls back to the file manager otherwise.
#[tauri::command]
fn open_in_vscode(path: Option<String>) -> bool {
    // No shell anywhere near this. The path is a project folder chosen by
    // whoever is using Claude Code, and a shell would happily read `&`, `^`, `%`
    // or `$` in a folder name as syntax. Finding the launcher ourselves and
    // handing the path over as a separate argument keeps it a path.
    let path = path.filter(|p| !p.is_empty());
    // It arrives in a hook payload: only an existing folder, given by its full
    // path, goes any further. `code` would read `--something` as an option, and
    // xdg-open would launch a file with whatever handles its type.
    if let Some(p) = path.as_deref() {
        let p = std::path::Path::new(p);
        if !(p.is_absolute() && p.is_dir()) {
            return false;
        }
    }
    if let Some(code) = platform::find_on_path("code") {
        let mut cmd = Command::new(code);
        if let Some(p) = path.as_deref() {
            cmd.arg(p);
        }
        if platform::no_console(&mut cmd).spawn().is_ok() {
            return true;
        }
    }
    if let Some(p) = path.as_deref() {
        platform::reveal_folder(p);
    }
    false
}

/// "Open terminal": brings forward the terminal or editor window the session
/// runs in, when it was found (see session_window.rs); otherwise opens the
/// folder in VS Code, as before.
#[tauri::command]
fn open_session(session_id: Option<String>, path: Option<String>) -> bool {
    let Some(owners) = session_id.as_deref().and_then(session_window::lookup) else {
        return open_in_vscode(path);
    };
    let folder = path.as_deref().map(session_window::folder_name).unwrap_or_default().to_string();
    #[cfg(windows)]
    {
        if platform::focus_session_window(&owners, &folder) {
            return true;
        }
        open_in_vscode(path)
    }
    // Linux asks the display server, KWin or the terminal, which can take a
    // moment: never on the UI thread a sync command runs on. VS Code still
    // opens when none of them could bring the window forward.
    #[cfg(target_os = "linux")]
    {
        std::thread::spawn(move || {
            if !platform::focus_session_window(&owners, &folder) {
                open_in_vscode(path);
            }
        });
        true
    }
}

/// The Claude Desktop pill's target: the Claude app (Windows, and Linux with
/// Anthropic's .deb).
#[tauri::command]
fn open_claude_desktop() -> bool {
    platform::open_claude_desktop()
}

/// The file behind a live diff, if it may be handed to the editor: an existing
/// regular file given by its full path. Anything else — a relative path, a
/// folder, a path `code` could read as an option — goes no further.
fn diff_file(path: &str) -> Option<&std::path::Path> {
    let p = std::path::Path::new(path);
    (p.is_absolute() && p.is_file()).then_some(p)
}

/// The diff card's ↗: opens the edited file in VS Code when `code` is on PATH,
/// otherwise shows its folder. The file itself is never opened by its type —
/// xdg-open or Explorer would run a script that Claude just wrote.
#[tauri::command]
fn open_file_in_vscode(path: String) -> bool {
    let Some(file) = diff_file(&path) else { return false };
    if let Some(code) = platform::find_on_path("code") {
        let mut cmd = Command::new(code);
        cmd.arg(file);
        if platform::no_console(&mut cmd).spawn().is_ok() {
            return true;
        }
    }
    if let Some(folder) = file.parent().filter(|d| d.is_dir()) {
        platform::reveal_folder(&folder.to_string_lossy());
    }
    false
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    app.exit(0);
}

/// Tray → Pause. Paused means paused: the pollers stop talking to the network,
/// not just the island stopping showing things.
#[tauri::command]
fn set_paused(paused: bool) {
    integrations::set_paused(paused);
}

// ── Claude Code hooks ─────────────────────────────────────────────────────────

#[tauri::command]
fn hooks_status() -> HookStatus {
    hooks::status()
}

/// Pill ID → whether that agent's hooks reach Miku. Read-only.
#[tauri::command]
fn agent_hooks_status() -> std::collections::HashMap<String, bool> {
    agent_hooks::status()
}

/// Returns the diff the user has to look at before anything is written.
#[tauri::command]
fn hooks_preview(install: bool) -> Result<HookPreview, String> {
    hooks::preview(install)
}

/// Only ever called from an explicit click in the settings window.
#[tauri::command]
fn hooks_apply(
    app: AppHandle,
    shared: State<Shared>,
    install: bool,
    fingerprint: String,
) -> Result<String, String> {
    // The fingerprint comes from the preview the user actually looked at, so a
    // settings.json that changed in between is refused rather than overwritten.
    let backup = hooks::write(install, &fingerprint)?;
    let updated = {
        let mut current = shared.settings.lock().unwrap_or_else(PoisonError::into_inner);
        current.hooks_installed = install;
        if let Err(err) = settings::save(&current) {
            log::line(format!("could not save settings: {err}"));
        }
        current.clone()
    };
    let _ = app.emit("settings-changed", updated);
    Ok(backup)
}

// ── Other agents' hooks and plugins ──────────────────────────────────────────

#[tauri::command]
fn agent_hooks_list() -> Vec<agents::AgentStatus> {
    agents::list()
}

/// The diff the user has to look at before anything is written.
#[tauri::command]
fn agent_hooks_preview(agent: String, install: bool) -> Result<config_file::Plan, String> {
    agents::preview(&agent, install)
}

/// Only ever called from an explicit click in the settings window, with the
/// fingerprint of the preview the user looked at.
#[tauri::command]
fn agent_hooks_apply(agent: String, install: bool, fingerprint: String) -> Result<String, String> {
    let backups = agents::apply(&agent, install, &fingerprint)?;
    let done = if install { "installed" } else { "removed" };
    log::line(format!("agent hooks {done} for {agent}"));
    Ok(backups)
}

// ── Plan usage ────────────────────────────────────────────────────────────────

/// The diff of putting the plan usage relay into (or taking it out of) the
/// status line, before anything is written.
#[tauri::command]
fn status_line_preview(install: bool) -> Result<HookPreview, String> {
    hooks::status_line_preview(install)
}

/// Only ever called from an explicit click in the settings window.
#[tauri::command]
fn status_line_apply(
    app: AppHandle,
    shared: State<Shared>,
    install: bool,
    fingerprint: String,
) -> Result<String, String> {
    let backup = hooks::status_line_write(install, &fingerprint)?;
    let updated = {
        let mut current = shared.settings.lock().unwrap_or_else(PoisonError::into_inner);
        current.plan_relay_installed = install;
        // As on the Mac: taking the relay out turns the pill off with it.
        if !install {
            current.show_plan_in_notch = false;
            current.show_plan_in_compact_island = false;
        }
        if let Err(err) = settings::save(&current) {
            log::line(format!("could not save settings: {err}"));
        }
        current.clone()
    };
    let _ = app.emit("settings-changed", updated);
    Ok(backup)
}

/// Codex plan usage, asked of the Codex CLI (`codex app-server`) when its pill
/// shows. Off the main thread: it can take a few seconds.
#[tauri::command]
async fn codex_plan_usage() -> Option<serde_json::Value> {
    tauri::async_runtime::spawn_blocking(codex_plan::read).await.ok().flatten()
}

#[tauri::command]
fn approval_decision(app: AppHandle, request_id: String, decision: String) {
    recap::record_decision(&app, &request_id, &decision);
    pipe::answer(&app, &request_id, &decision);
}

/// An option picked on the island for a question Claude Code asked.
#[tauri::command]
fn approval_answer(
    app: AppHandle,
    request_id: String,
    answers: std::collections::HashMap<String, serde_json::Value>,
) {
    // An answered question is not an Allow / Deny: nothing for the recap.
    recap::forget_request(&app, &request_id);
    pipe::answer_question(&app, &request_id, &answers);
}

/// The island has the card on screen, so the long wait for a human may begin.
/// Until this arrives the relay only waits a few hundred milliseconds, which is
/// what stops a paused or unresponsive island from freezing Claude Code.
#[tauri::command]
fn approval_ack(app: AppHandle, request_id: String) {
    pipe::acknowledge(&app, &request_id);
}

/// Nobody can act on this request — the island is paused, or another card is
/// already up. Claude Code falls back to asking in the terminal immediately.
#[tauri::command]
fn approval_decline(app: AppHandle, request_id: String) {
    recap::forget_request(&app, &request_id);
    pipe::decline(&app, &request_id);
}

// ── Chat, files and secrets ───────────────────────────────────────────────────

/// One chat turn with the provider picked in the chat view. API keys and any
/// file bytes stay on the Rust side.
#[tauri::command]
async fn chat_send(
    app: AppHandle,
    shared: State<'_, Shared>,
    chat: State<'_, Chat>,
    query: String,
    context: Option<ChatContext>,
    mail: Option<bool>,
) -> Result<ChatReply, String> {
    let settings = shared.settings.lock().unwrap_or_else(PoisonError::into_inner).clone();
    // The chat's Mail switch: the latest Outlook messages ride under the request, and the
    // system prompt says how to write a plan (mail/plan.rs) that runs only after a click.
    if mail == Some(true) {
        let query = mail::decorate(&query).await;
        mail::MAIL_TURN.store(true, std::sync::atomic::Ordering::Relaxed);
        let reply = chat::send(&app, &chat, &settings, query, context).await;
        mail::MAIL_TURN.store(false, std::sync::atomic::Ordering::Relaxed);
        return reply;
    }
    chat::send(&app, &chat, &settings, query, context).await
}

/// The models a provider offers, for the picker in the chat view. Only asked
/// once the user picked that provider, and only with its key or address.
#[tauri::command]
async fn chat_models(shared: State<'_, Shared>, provider: String) -> Result<Vec<ModelInfo>, String> {
    let settings = shared.settings.lock().unwrap_or_else(PoisonError::into_inner).clone();
    chat::models(&settings, &provider).await
}

/// The Claude API settings use their own key even when chat uses a CLI plan.
#[tauri::command]
async fn claude_api_models() -> Result<Vec<ModelInfo>, String> {
    claude::available_models().await
}

/// Settings → Local models → Connect: does the server answer, and with which models?
#[tauri::command]
async fn local_connect(provider: String, url: String) -> Result<local_chat::Connected, String> {
    local_chat::connect(&provider, &url).await
}

/// Stores the custom server's key for the address typed next to it; it is only
/// ever sent to that address.
#[tauri::command]
fn local_set_key(url: String, key: String) -> Result<(), String> {
    local_chat::set_custom_key(&url, &key)
}

#[tauri::command]
fn chat_reset(chat: State<Chat>) {
    chat.reset();
}

/// Copies a dropped file into the inbox and reports its name back.
/// The copy runs off the main thread: a big file would otherwise freeze the
/// island (and Miku catching it) for as long as the disk takes.
#[tauri::command]
async fn ingest_file(app: AppHandle, path: String) -> Result<DroppedFile, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // How far along, for Miku's copy bar: ten times a second is plenty.
        let mut last = std::time::Instant::now();
        files::ingest_with(&path, &mut |copied, total| {
            if last.elapsed() >= std::time::Duration::from_millis(100) {
                last = std::time::Instant::now();
                let _ = app.emit("ingest-progress", serde_json::json!({ "path": &path, "copied": copied, "total": total }));
            }
        })
    })
        .await
        .map_err(|e| e.to_string())?
}

/// The shelf: what Miku caught, newest first (files.rs).
#[tauri::command]
fn shelf_list() -> Vec<files::ShelfFile> {
    files::shelf_list()
}

#[tauri::command]
fn shelf_remove(name: String) -> Result<(), String> {
    files::shelf_remove(&name)
}

#[tauri::command]
fn shelf_clear() {
    files::shelf_clear();
}

#[tauri::command]
fn shelf_open(name: String) -> Result<(), String> {
    platform::open_path(&files::shelf_path(&name)?);
    Ok(())
}

/// One file shown in its folder, or the shelf's folder itself.
#[tauri::command]
fn shelf_reveal(name: Option<String>) -> Result<(), String> {
    match name {
        Some(n) => platform::reveal_file(&files::shelf_path(&n)?),
        None => {
            let dir = files::inbox_dir();
            let _ = std::fs::create_dir_all(&dir);
            platform::reveal_folder(&dir.to_string_lossy());
        }
    }
    Ok(())
}

/// Drags shelf files out of the island; false where the platform cannot yet.
#[tauri::command]
fn shelf_drag(app: AppHandle, window: tauri::WebviewWindow, names: Vec<String>) -> Result<bool, String> {
    let paths = names.iter().map(|n| files::shelf_path(n)).collect::<Result<Vec<_>, _>>()?;
    platform::drag_files(&app, &window, paths)
}

/// The island may only ask whether a key exists — never read it.
#[tauri::command]
fn secret_present(key: String) -> bool {
    secrets::present(&key)
}

/// Whether Claude can answer: an API key, or else the user's own Claude Code.
#[tauri::command]
fn claude_ready() -> bool {
    claude::ready()
}

/// Settings → Chat → Your AI subscriptions: each provider's switch and
/// whether its terminal tool is installed (looked up again on every call).
#[tauri::command]
fn subscription_status(shared: State<Shared>) -> Vec<cli_relay::Status> {
    let settings = shared.settings.lock().unwrap_or_else(PoisonError::into_inner).clone();
    cli_relay::status(&settings)
}

/// A switch under "Your AI subscriptions" moved: saved, and both windows told.
#[tauri::command]
fn subscription_set(app: AppHandle, shared: State<Shared>, provider: String, on: bool) -> Vec<cli_relay::Status> {
    let settings = {
        let mut current = shared.settings.lock().unwrap_or_else(PoisonError::into_inner);
        cli_relay::set(&mut current, &provider, on);
        current.clone()
    };
    settings::save_soon(&app);
    let status = cli_relay::status(&settings);
    let _ = app.emit("settings-changed", settings);
    status
}

/// The per-tool approval choices moved ("ask" / "always allow", Settings →
/// Agents → Approvals, or the card's Always button): saved, both windows told.
#[tauri::command]
fn approval_modes_set(app: AppHandle, shared: State<Shared>, modes: std::collections::BTreeMap<String, settings::ToolMode>) -> Result<(), String> {
    if modes.len() > 64 {
        return Err("too many tools".into());
    }
    if modes.keys().any(|k| k.is_empty() || k.chars().count() > 64) {
        return Err("bad tool name".into());
    }
    let settings = {
        let mut current = shared.settings.lock().unwrap_or_else(PoisonError::into_inner);
        current.approval_modes = modes;
        current.clone()
    };
    settings::save_soon(&app);
    let _ = app.emit("settings-changed", settings);
    Ok(())
}

#[tauri::command]
fn secret_set(app: AppHandle, key: String, value: String) -> Result<(), String> {
    // Bound to its server's address: only local_set_key may store it.
    if key == local_chat::CUSTOM_KEY {
        return Err("use local_set_key".into());
    }
    let before = (key == "github-token").then(|| secrets::get(&key));
    secrets::set(&key, &value)?;
    if key == claude::KEY {
        voice::sync(&app);
    }
    if let Some(before) = before {
        if secrets::get(&key) != before {
            integrations::github_token_changed(&app);
        }
    }
    if key == "gitea-token" || key == "gitea-url" {
        integrations::gitea_credentials_changed(&app);
    }
    Ok(())
}

#[tauri::command]
fn secret_clear(app: AppHandle, key: String) -> Result<(), String> {
    let had = key == "github-token" && secrets::present(&key);
    secrets::clear(&key)?;
    if key == claude::KEY {
        voice::sync(&app);
    }
    if had {
        integrations::github_token_changed(&app);
    }
    if key == "gitea-token" || key == "gitea-url" {
        integrations::gitea_credentials_changed(&app);
    }
    Ok(())
}

/// Opens the configured n8n instance — the URL lives in the Credential Manager.
#[tauri::command]
fn open_n8n() {
    if let Some(url) = secrets::get("n8n-url") {
        open_url(url);
    }
}

/// Refresh buttons in the integration cards.
#[tauri::command]
async fn refresh_integration(app: AppHandle, id: String) {
    integrations::poll_once(app, &id).await;
}

/// The GitHub card was opened: refetch its `section` ("pulse" or "activity")
/// if it is stale. The pollers still decline while the pill is off or paused.
#[tauri::command]
fn github_refresh(section: String) {
    integrations::github_refresh_if_stale(&section);
}

/// Lets the island write to the same log as the Rust side.
#[tauri::command]
fn log_line(message: String) {
    log::line(format!("ui  {message}"));
}

// ── Global shortcuts ──────────────────────────────────────────────────────────

/// How each global shortcut went: registered, taken by another app, and so on.
#[tauri::command]
fn shortcuts_status(app: AppHandle) -> shortcuts::Report {
    shortcuts::status(&app)
}

/// Settings is recording a new combination: let go of ours meanwhile, so the
/// keys reach the recorder instead of running an action. `false` takes them back.
#[tauri::command]
fn shortcuts_suspend(app: AppHandle, shared: State<Shared>, suspended: bool) {
    if suspended {
        shortcuts::suspend(&app);
    } else {
        let stored = shared.settings.lock().unwrap_or_else(PoisonError::into_inner).shortcuts.clone();
        shortcuts::apply(&app, &stored);
    }
}

// ── Settings window ───────────────────────────────────────────────────────────

/// WebView2 allows exactly one browser environment per app, and its options are
/// fixed by whichever webview is created first. Every window must therefore ask
/// for the *same* arguments as the island (see `additionalBrowserArgs` in
/// tauri.conf.json) — a mismatch makes the second window come up blank, with no
/// error anywhere.
pub(crate) const BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required";

/// Set once the app is on its way out: the island's Destroyed watcher must
/// not rebuild a window during shutdown.
pub(crate) static EXITING: AtomicBool = AtomicBool::new(false);

/// In a dev build the pages are served by Vite, so the second window needs the
/// absolute dev URL; a bundled build resolves it inside the app bundle.
fn settings_page_url(app: &AppHandle) -> WebviewUrl {
    #[cfg(dev)]
    if let Some(mut base) = app.config().build.dev_url.clone() {
        base.set_path("/settings.html");
        return WebviewUrl::External(base);
    }
    let _ = app;
    WebviewUrl::App("settings.html".into())
}

/// The Miku window (Flow dictation, the Notetaker and every setting of the
/// island), labelled "settings" since it grew out of the settings window.
pub const HUB_LABEL: &str = "settings";

/// The Miku window is created hidden at launch and only ever shown and
/// hidden afterwards. A WebView2 window created later — on the main thread or
/// not — silently comes up blank in this app, so the window that works is the
/// one that exists before the island's webview does.
fn create_settings_window(app: &AppHandle) {
    let url = settings_page_url(app);
    match WebviewWindowBuilder::new(app, HUB_LABEL, url)
        .additional_browser_args(BROWSER_ARGS)
        .title("Miku")
        .inner_size(1100.0, 720.0)
        .min_inner_size(820.0, 560.0)
        .resizable(true)
        .visible(false)
        .center()
        .build()
    {
        Ok(win) => {
            let this = win.clone();
            win.on_window_event(move |event| match event {
                // Closing it must never destroy it, or it could never be reopened:
                // the page asks "to the tray or quit?" (hub_close). A second X
                // while that question is up hides it anyway, so a page that
                // can't answer never traps the window.
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    if CLOSE_ASKED.swap(true, Ordering::Relaxed) {
                        hide_hub(&this);
                    } else {
                        let _ = this.emit_to(HUB_LABEL, "hub-close-asked", ());
                    }
                }
                // Minimised (a 0×0 resize on Windows) or back from it.
                tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Focused(true) => {
                    let on = this.is_visible().unwrap_or(false) && !this.is_minimized().unwrap_or(false);
                    set_hub_shown(&this, on);
                }
                _ => {}
            });
        }
        Err(err) => log::line(format!("Miku window failed: {err}")),
    }
}

/// Whether the Miku window is on screen (shown and not minimised). Its page
/// animates its canvases only then (hub/hero.ts): WebKitGTK can keep
/// `document.visibilityState` at "visible" for a hidden window, and its
/// animation loop then kept a core busy with the window closed (#792).
static HUB_SHOWN: AtomicBool = AtomicBool::new(false);

fn set_hub_shown(win: &tauri::WebviewWindow, shown: bool) {
    if HUB_SHOWN.swap(shown, Ordering::Relaxed) != shown {
        let _ = win.emit_to(HUB_LABEL, "hub-visible", shown);
    }
}

/// The window's X was clicked and the page's "to the tray or quit?" is up.
static CLOSE_ASKED: AtomicBool = AtomicBool::new(false);

fn hide_hub(win: &tauri::WebviewWindow) {
    CLOSE_ASKED.store(false, Ordering::Relaxed);
    platform::hide_window(win);
    set_hub_shown(win, false);
}

/// The page's answer to `hub-close-asked`: "tray" hides the window, "quit"
/// quits Miku, anything else (Cancel) keeps it open.
#[tauri::command]
fn hub_close(app: AppHandle, choice: String) {
    CLOSE_ASKED.store(false, Ordering::Relaxed);
    match choice.as_str() {
        "quit" => app.exit(0),
        "tray" => {
            if let Some(win) = app.get_webview_window(HUB_LABEL) {
                hide_hub(&win);
            }
        }
        _ => {}
    }
}

/// Whether the Miku window is on screen, for what only it shows.
pub(crate) fn hub_is_shown() -> bool {
    HUB_SHOWN.load(Ordering::Relaxed)
}

/// The Acrylic surface behind a transparent webview, where Windows can do it.
/// Applied after creation and best-effort: a system without the effect (an old
/// build, DWM off) only loses the blur, never the window. Tells the page with
/// `material` so its panels go translucent only when the blur is really there.
#[cfg(windows)]
pub fn apply_glass(win: &tauri::WebviewWindow) {
    use tauri::utils::config::WindowEffectsConfig;
    let applied = win
        .set_effects(WindowEffectsConfig {
            effects: vec![tauri::window::Effect::Acrylic],
            state: None,
            radius: None,
            color: None,
            interactive: false,
        })
        .is_ok();
    crate::log::line(format!("glass: acrylic {applied}"));
    if applied {
        let _ = win.emit("material", true);
    }
}

/// Nothing on Linux: the compositor's blur is a surface setting, not ours.
#[cfg(not(windows))]
pub fn apply_glass(_win: &tauri::WebviewWindow) {}

/// The page asks once at load, in case it missed the event.
#[tauri::command]
fn hub_shown() -> bool {
    HUB_SHOWN.load(Ordering::Relaxed)
}

pub fn show_settings_window(app: &AppHandle) {
    show_hub(app, Some("general"));
}

/// Shows the Miku window, on `page` when given ("dictation", "notes",
/// "settings", "general", "shortcuts"…).
pub fn show_hub(app: &AppHandle, page: Option<&str>) {
    let Some(win) = app.get_webview_window(HUB_LABEL) else {
        // Creating it at startup can fail on some machines (WebView2
        // 0x80070578, #775): try again now, on the main thread, where
        // window creation can't deadlock a command.
        log::line("Miku window missing, creating it again");
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            create_settings_window(&handle);
            if let Some(win) = handle.get_webview_window(HUB_LABEL) {
                platform::show_window(&win);
                platform::bring_to_foreground(&win);
                set_hub_shown(&win, true);
            }
        });
        return;
    };
    if let Some(page) = page {
        let _ = win.emit("hub-page", page.to_string());
    }
    let _ = win.unminimize();
    platform::show_window(&win);
    // The command bar runs in the island, a window that never takes the
    // foreground; Windows then refuses a bare SetForegroundWindow. The helper
    // attaches to the foreground thread first, so the page the user asked for
    // really comes to the front instead of only lighting the taskbar.
    platform::bring_to_foreground(&win);
    set_hub_shown(&win, true);
}

/// The argument the login item starts Miku with.
const AUTOSTART_ARG: &str = "--autostart";

/// Miku started with the computer, not opened by the user: the window stays hidden.
pub fn launched_at_login() -> bool {
    std::env::args().any(|a| a == AUTOSTART_ARG)
}

#[tauri::command]
fn open_settings_window(app: AppHandle, page: Option<String>) {
    show_hub(&app, Some(page.as_deref().unwrap_or("general")));
}

// ── The dock ──
// Miku's own strip at the bottom of the screen (dock.rs, src/dock/): the apps
// pinned to it, and the windows that are open. Created hidden at launch like
// the Miku window (create_settings_window) — a WebView2 window created later
// comes up blank in this app, so the window that works is the one that exists
// before the island's webview does.

pub const DOCK_LABEL: &str = "dock";

/// In a dev build the pages are served by Vite, so the dock needs the
/// absolute dev URL; a bundled build resolves it inside the app bundle.
fn dock_page_url(app: &AppHandle) -> WebviewUrl {
    #[cfg(dev)]
    if let Some(mut base) = app.config().build.dev_url.clone() {
        base.set_path("/dock.html");
        return WebviewUrl::External(base);
    }
    let _ = app;
    WebviewUrl::App("dock.html".into())
}

fn create_dock_window(app: &AppHandle) {
    let url = dock_page_url(app);
    match WebviewWindowBuilder::new(app, DOCK_LABEL, url)
        .additional_browser_args(BROWSER_ARGS)
        .title("Miku")
        .inner_size(760.0, 60.0)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(false)
        .build()
    {
        Ok(win) => {
            #[cfg(windows)]
            {
                apply_glass(&win);
                // A dock that steals the focus from the app the user is in
                // would be worse than no dock: its clicks stay clicks.
                crate::platform::make_non_activating(&win);
            }
        }
        Err(err) => log::line(format!("Dock window failed: {err}")),
    }
}

/// Puts the dock at the bottom of the screen it lives on, then shows it
/// without taking the focus — it must never steal the keyboard from the app
/// the user is in.
pub fn show_dock(app: &AppHandle) {
    let Some(win) = app.get_webview_window(DOCK_LABEL) else {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            create_dock_window(&handle);
            if let Some(win) = handle.get_webview_window(DOCK_LABEL) {
                place_dock(&win);
                let _ = win.show();
                let _ = win.emit_to(DOCK_LABEL, "dock-visible", true);
            }
        });
        return;
    };
    place_dock(&win);
    platform::show_window(&win);
    let _ = win.emit_to(DOCK_LABEL, "dock-visible", true);
}

/// Bottom-centre of the primary screen, a step off the very edge — the same
/// place Windows' own taskbar keeps clear of (the dock sits above it).
fn place_dock(win: &tauri::WebviewWindow) {
    let Ok(Some(monitor)) = win.primary_monitor() else { return };
    let scale = monitor.scale_factor();
    let size = monitor.size();
    let pos = monitor.position();
    let w = (760.0 * scale) as i32;
    let h = (60.0 * scale) as i32;
    let sh = size.height as i32;
    let sw = size.width as i32;
    let x = pos.x + (sw - w) / 2;
    let y = pos.y + sh - h - (8.0 * scale) as i32;
    let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
}

pub fn hide_dock(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(DOCK_LABEL) {
        platform::hide_window(&win);
        // The page stops its polling: a hidden strip that kept walking the
        // window list every two seconds was the lag nothing asked for.
        let _ = win.emit_to(DOCK_LABEL, "dock-visible", false);
    }
}

/// Whether the dock is on screen (shown and not put away) — the page asks once
/// at load, in case it missed the event, like the Miku window does.
#[tauri::command]
fn dock_shown(app: AppHandle) -> bool {
    app.get_webview_window(DOCK_LABEL)
        .map(|w| w.is_visible().unwrap_or(false))
        .unwrap_or(false)
}

/// The tray's "Dock" and the settings' switch: flips the preference in the
/// settings the whole app shares, and lets the file follow — writing the file
/// alone would be overwritten by the next save from the shared snapshot.
#[tauri::command]
fn dock_toggle(app: AppHandle, shared: State<Shared>) -> bool {
    let now = {
        let mut current = shared.settings.lock().unwrap_or_else(PoisonError::into_inner);
        current.dock.shown = !current.dock.shown;
        current.dock.shown
    };
    settings::save_soon(&app);
    if now {
        show_dock(&app);
    } else {
        hide_dock(&app);
    }
    now
}

/// The dock's pin form is the one thing on the strip that wants the keyboard:
/// while it is used the window may activate, like the island's own fields.
#[tauri::command]
fn dock_focus_window(app: AppHandle, focused: bool) {
    let Some(win) = app.get_webview_window(DOCK_LABEL) else { return };
    platform::set_activating(&win, focused);
    if focused {
        let _ = win.set_focus();
    }
}

pub fn run() {
    platform::prepare_environment();
    // An install that predates the rebrand keeps its settings and history: the
    // old folders are copied into the new ones before anything reads them.
    platform::migrate_legacy_dirs();
    let loaded = settings::load();
    // Gmail's watch and the Mail poll index without an AppHandle: they read the
    // switches from Memory's own copy.
    memory::init().set_sources(&loaded.memory_sources);
    i18n::set_picked(&loaded.language);
    let gate = Arc::new(PollGate::new());

    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            // `kanon --shortcut <action>`: what a desktop's own keyboard
            // settings run where we can't listen for keys ourselves (Wayland).
            match shortcuts::from_args(&argv) {
                Some(action) => shortcuts::dispatch(app, action),
                // Opening Miku again (its shortcut, the Start menu) shows its window.
                None => show_hub(app, None),
            }
        }))
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec![AUTOSTART_ARG])));
    // Where no global shortcut can work, the plugin isn't even started.
    if platform::global_shortcuts_blocked().is_none() {
        builder = builder.plugin(shortcuts::plugin());
    }

    builder
        .manage(Shared {
            settings: Mutex::new(loaded.clone()),
            gate: gate.clone(),
            island_seen: AtomicU64::new(flow::store::now_ms()),
            hub_seen: AtomicU64::new(flow::store::now_ms()),
        })
        .manage(Pending::default())
        .manage(Chat::default())
        .manage(shortcuts::Registry::default())
        .manage(recap::load())
        .manage(memory::init())
        .manage(handoff::init())
        .invoke_handler(tauri::generate_handler![
            boot,
            island_heartbeat,
            hub_heartbeat,
            mail::mail_refresh,
            mail::mail_more,
            mail::mail_search,
            mail::mail_detail,
            mail::mail_open,
            mail::mail_act,
            mail::mail_triage,
            mail::mail_triage_set,
            mail::mail_journal_clear,
            mail::mail_undo,
            mail::mail_plan_show,
            mail::mail_plan_test,
            mail::mail_plan_start,
            mail::mail_plan_cancel,
            save_settings,
            dock::dock_list,
            dock::dock_focus,
            dock::dock_minimize,
            dock::dock_launch,
            dock_shown,
            dock_toggle,
            dock_focus_window,
            emit_skin_preview,
            set_system_languages,
            set_collapsed,
            set_island_rect,
            focus_window,
            reposition,
            fit_zoom,
            hub_shown,
            stage::hub_stage_state,
            list_monitors,
            open_url,
            open_gitlab_url,
            open_gitea,
            open_gitea_url,
            open_in_vscode,
            open_session,
            open_claude_desktop,
            open_file_in_vscode,
            quit_app,
            hooks_status,
            agent_hooks_status,
            hooks_preview,
            hooks_apply,
            agent_hooks_list,
            agent_hooks_preview,
            agent_hooks_apply,
            status_line_preview,
            status_line_apply,
            codex_plan_usage,
            approval_decision,
            approval_answer,
            approval_ack,
            approval_decline,
            log_line,
            chat_send,
            chat_models,
            claude_api_models,
            local_connect,
            local_set_key,
            chat_reset,
            ingest_file,
            shelf_list,
            shelf_remove,
            shelf_clear,
            shelf_open,
            shelf_reveal,
            shelf_drag,
            secret_present,
            claude_ready,
            subscription_status,
            subscription_set,
            secret_set,
            secret_clear,
            refresh_integration,
            github_refresh,
            open_n8n,
            open_settings_window,
            hub_close,
            set_paused,
            shortcuts_status,
            shortcuts_suspend,
            lyrics::lyrics_set_visible,
            lyrics::lyrics_set_placement,
            lyrics::lyrics_set_look,
            lyrics::lyrics_window_size,
            lyrics::lyrics_auto_show,
            lyrics::lyrics_auto_hide,
            lyrics::lyrics_resize,
            lyrics::lyrics_visible,
            lyrics::lyrics_prefs,
            lyrics::lyrics_fetch,
            ics::ics_fetch,
            gmail::gmail_check,
            open_chat_app,
            widgets::widget_system,
            widgets::widget_weather,
            recap::recap_history,
            recap::recap_prefs,
            recap::recap_set_enabled,
            recap::recap_set_hide_projects,
            recap::recap_mark_shown,
            recap::recap_clear,
            recap::recap_save_png,
            recap::recap_reveal_saved,
            desktop::desktop_mochi_info,
            desktop::desktop_mochi_pick_up,
            desktop::desktop_mochi_carry,
            desktop::desktop_mochi_carry_end,
            desktop::desktop_mochi_drag_begin,
            desktop::desktop_mochi_drag_move,
            desktop::desktop_mochi_drag_end,
            desktop::desktop_mochi_fly_out,
            desktop::desktop_mochi_fly_home,
            desktop::desktop_mochi_set_asleep,
            sounds::custom_sounds,
            sounds::custom_sound,
            sounds::reveal_sounds_folder,
            sounds::reload_sounds,
            sounds::save_custom_sound,
            spotify::spotify_refresh,
            spotify::spotify_control,
            spotify::spotify_open,
            spotify::spotify_installed,
            music::music_watch,
            whatsapp::whatsapp_island,
            whatsapp::whatsapp_open,
            whatsapp::whatsapp_close,
            whatsapp::whatsapp_mark_all_read,
            whatsapp::whatsapp_send,
            whatsapp::whatsapp_ignore,
            whatsapp::whatsapp_unignore,
            whatsapp::whatsapp_settings,
            whatsapp::whatsapp_set_options,
            whatsapp::whatsapp_save_gateway,
            whatsapp::whatsapp_test,
            whatsapp::whatsapp_install,
            flow::flow_status,
            flow::flow_set_prefs,
            flow::flow_history,
            flow::flow_delete,
            flow::flow_clear,
            flow::flow_stats,
            flow::flow_words,
            flow::flow_set_words,
            flow::flow_snippets,
            flow::flow_set_snippets,
            flow::flow_styles,
            flow::flow_set_styles,
            flow::flow_running_apps,
            flow::flow_copy,
            flow::flow_paste_again,
            flow::flow_models_download,
            flow::flow_models_remove,
            flow::pill_state,
            flow::pill_hot,
            flow::pill_hover,
            flow::pill_action,
            notes::notes_state,
            notes::notes_start,
            notes::notes_stop,
            notes::notes_rename,
            notes::notes_rename_speaker,
            notes::notes_toggle_todo,
            notes::notes_delete,
            notes::notes_summarize,
            notes::notes_retry,
            notes::notes_markdown,
            notes::notes_export,
            notes::notes_open_todos,
            handoff::handoff_agents,
            handoff::handoff_recents,
            handoff::handoff_sessions,
            handoff::handoff_start,
            handoff::handoff_cancel,
            handoff::handoff_reveal,
            handoff::handoff_copy_result,
            handoff::handoff_from,
            memory::memory_search,
            memory::memory_stats,
            memory::memory_clear,
            memory::memory_rebuild,
            memory::memory_refresh,
            memory::memory_replace_source,
            memory::memory_put,
            memory::memory_remove,
            memory::memory_ask,
            memory::memory_remember,
            memory::memory_remember_update,
            memory::memory_remembered,
            memory::memory_forget,
            memory::memory_journal,
            memory::memory_semantic_status,
            memory::memory_embed_pending,
            memory::memory_embed_clear,
            routines::routine_event,
            voice::voice_done,
            voice::voice_say_native,
            update::update_status,
            update::update_set_consent,
            update::update_check,
            update::update_shown,
            update::update_show,
            update::update_later,
            tray::tray_update_hint,
            tray::tray_state_hint,
            approval_modes_set,
            update::update_dismiss,
            update::update_install,
            update::update_open_page,
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            tray::build(&handle)?;
            // Before the island: see create_settings_window.
            create_settings_window(&handle);
            // The dock too: created hidden, shown only when its setting is on.
            create_dock_window(&handle);
            if loaded.dock.shown {
                show_dock(&handle);
            }
            // Same rule for Mochi's desktop window and the dictation pill.
            desktop::setup(&handle);
            flow::setup(&handle);
            notes::setup(&handle);
            // Memory: the local index of what Miku already read. Its own
            // thread, a few seconds after launch; never on the boot path.
            memory::start(handle.clone());
            // Rutinitas Miku: the clock for scheduled routines, on its own
            // thread. Event routines are matched by routine_event.
            routines::start(handle.clone());
            // And for the floating lyrics overlay (lyrics.rs).
            lyrics::setup(&handle);

            if let Some(win) = island::window(&handle) {
                island::attach(&handle, &win, Some(&loaded.screen));
            }
            gate.collapsed.store(false, Ordering::Relaxed);
            // Nothing drawn yet, so nothing takes the mouse until the page
            // reports the island's shape.
            if !platform::CURSOR_POLL {
                island::refresh_click_through(&handle, &gate);
            }
            gate.set_active(true);
            island::spawn_cursor_poll(handle.clone(), gate.clone());
            island::spawn_content_watch(handle.clone());

            log::line(format!("--- Miku {} started ---", env!("CARGO_PKG_VERSION")));
            // Neither is needed before a hook event arrives, and both cost a
            // moment (a Credential Manager walk; an exe copy check): off the
            // launch path. The exe from the previous run is already in place,
            // so a hook firing before the copy is done still finds one.
            {
                let handle = handle.clone();
                std::thread::spawn(move || {
                    hooks::ensure_hook_exe(&handle);
                    secrets::purge_retired();
                });
            }
            pipe::start(handle.clone());
            integrations::start(handle.clone());
            mail::start(handle.clone());
            // Gmail's unread, read-only over IMAP, a look a minute while the
            // account is linked (gmail.rs): arrivals grow a card out of the
            // capsule, the briefing reads the count. Linux too — IMAP has no
            // Windows-only corner.
            gmail::start(handle.clone());
            // Lyrics are on by default, and the island draws them from the
            // Music pill's events: without that pill declared at launch there
            // are no events at all, and the top pill would sit empty.
            // declare_music_pill syncs the player itself.
            if lyrics_on(&handle) {
                settings::declare_music_pill(&handle);
            }
            spotify::sync(&handle, &loaded.active_integrations);
            system_health::sync(&handle, &loaded.active_integrations);
            // Mochi reacts to the charger and to a low battery whether or not
            // the System pill is declared, so the battery is watched on its own.
            system_health::start_battery_watch(handle.clone());
            #[cfg(windows)]
            pc_notifications::start(handle.clone());
            // WhatsApp (experimental): nothing runs unless it is turned on and its pill is active.
            whatsapp::start(&handle, &loaded.active_integrations);
            shortcuts::apply(&handle, &loaded.shortcuts);
            // New versions: nothing goes to GitHub until the user agrees (update.rs).
            update::start(handle.clone());
            if loaded.autostart {
                // Login items written before 0.5 start Miku without --autostart:
                // writing it again adds it, so the window stays hidden at login.
                let _ = handle.autolaunch().enable();
            }
            let open_window = flow::get(&handle).map(|f| f.store.lock().unwrap_or_else(PoisonError::into_inner).prefs.open_at_launch).unwrap_or(false);
            if open_window && !launched_at_login() {
                show_hub(&handle, None);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Miku")
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested { .. } = event {
                EXITING.store(true, Ordering::Relaxed);
            }
            if let tauri::RunEvent::Exit = event {
                // Whatever a debounced save still holds reaches the disk.
                settings::flush(app);
                notes::shutdown(app);
                // GOWA started by Miku stops with it; the conversations were only in memory.
                whatsapp::shutdown();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::{chat_deep_link, diff_file, is_forge_instance_url};

    #[test]
    fn chat_cards_follow_where_the_app_said_its_toast_leads() {
        // A toast that said nothing opens the app as a whole (Discord writes
        // no launch today).
        assert_eq!(chat_deep_link("discord", ""), Some("discord://".to_string()));
        assert_eq!(chat_deep_link("line", ""), Some("line://".to_string()));
        // A chat the app itself named is followed as it stands.
        assert_eq!(
            chat_deep_link("discord", "discord://-/channels/@me/123456789012345678"),
            Some("discord://-/channels/@me/123456789012345678".to_string())
        );
        assert_eq!(chat_deep_link("line", "line://ti/g/42"), Some("line://ti/g/42".to_string()));
        // The discord.com address the app deep-links by becomes its own
        // open-link form.
        assert_eq!(
            chat_deep_link("discord", "https://discord.com/channels/@me/123456789012345678"),
            Some("discord://app/open#/channels/@me/123456789012345678".to_string())
        );
        // A launch naming another scheme is not ours to follow.
        assert_eq!(chat_deep_link("discord", "ms-phone://conversation/1"), Some("discord://".to_string()));
        assert_eq!(chat_deep_link("line", "https://line.me/R/ti/g/42"), Some("line://".to_string()));
        // Unknown apps open nothing.
        assert_eq!(chat_deep_link("whatsapp", ""), None);
    }


    #[test]
    fn forge_links_stay_on_the_configured_instance() {
        let instance = reqwest::Url::parse("https://git.example.com/team/").unwrap();
        assert!(is_forge_instance_url(
            &reqwest::Url::parse("https://git.example.com/team/me/project").unwrap(),
            &instance,
        ));
        assert!(!is_forge_instance_url(
            &reqwest::Url::parse("https://git.example.com/other/project").unwrap(),
            &instance,
        ));
        assert!(!is_forge_instance_url(
            &reqwest::Url::parse("https://evil.example/team/me/project").unwrap(),
            &instance,
        ));
    }

    #[test]
    fn only_an_existing_file_by_its_full_path_reaches_the_editor() {
        let dir = std::env::temp_dir().join(format!("kanon-diff-file-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("edited.ts");
        std::fs::write(&file, "x").unwrap();

        assert!(diff_file(&file.to_string_lossy()).is_some());
        // A folder, a missing file, a relative path or an option never pass.
        assert!(diff_file(&dir.to_string_lossy()).is_none());
        assert!(diff_file(&dir.join("missing.ts").to_string_lossy()).is_none());
        assert!(diff_file("edited.ts").is_none());
        assert!(diff_file("--help").is_none());
        assert!(diff_file("").is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
