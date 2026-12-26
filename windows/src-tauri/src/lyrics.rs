// The floating lyrics overlay — MiniLyrics' idea on Windows and Linux: a small
// always-on-top strip that follows whatever Spotify plays and shows the line
// being sung, with the ones around it.
//
// The window is created at launch, hidden, like the Miku window and the
// dictation pill: a WebView2 window built after the island comes up blank in
// this app (see create_settings_window in lib.rs). `lyrics_set_visible` only
// shows and hides it, and remembers the choice.
//
// The window itself is dumb: it listens to the same `spotify` events the island
// does, runs the clock on from `positionAt` and draws. Only the lyrics text
// comes from here, because the page cannot reach the network (the app's CSP is
// `connect-src 'self' ipc:`), and because a request the app makes must be
// checked: https only, and never to this machine or a private network.

use std::sync::{Condvar, Mutex};
use std::time::Duration;

use reqwest::Url;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

/// The window's label, and what the island's player events are mirrored to.
pub const WINDOW_LABEL: &str = "lyrics";

/// The service the words come from: LRCLIB, which needs no key and no account.
const LRCLIB: &str = "https://lrclib.net/api";
/// NetEase Cloud Music: word-timed lyrics ("yrc"), the first source unless the
/// user turned it off (Settings → Lyrics). Its API is unofficial and may change:
/// LRCLIB is always the fallback.
pub(crate) const NETEASE: &str = "https://music.163.com/api";

/// The window's logical size, only as a fallback: `LyricsPref` carries the
/// user's own, and is what the window is actually built with.
const WIDTH: f64 = 420.0;
const HEIGHT: f64 = 160.0;
/// Above the bottom edge, in logical px, on a first show.
const MARGIN: f64 = 72.0;

/// Where WebView2 is told to park a hidden window off-screen (the pill's trick).
const PARKED: (f64, f64) = (-32000.0, -32000.0);

/// Ceiling for a lyrics answer. A long song's LRC is a few KB.
const MAX_LYRICS: usize = 256 * 1024;

/// What a show/hide remembered.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LyricsPref {
    /// The user turned the overlay on.
    pub shown: bool,
    /// Where lyrics are drawn by default: in the island or in the floating window.
    /// A file from before this field existed reads as "island", not as "".
    #[serde(default = "default_placement", deserialize_with = "placement_field")]
    pub placement: String,
    /// Its top-left corner, in physical screen pixels, where they last put it.
    pub spot: Option<(f64, f64)>,
}

impl Default for LyricsPref {
    fn default() -> Self {
        // Lyrics are on from the first launch, drawn in the top island: a song
        // that starts shows its words without anyone opening Settings first.
        // Settings → General → Floating lyrics is where they are turned off.
        Self { shown: true, placement: "island".into(), spot: None }
    }
}

/// `placement` as the island and the overlay read it. A file written by a build
/// that had no such field (or with a value we do not know) reads as "island",
/// which is where lyrics are drawn by default.
fn placement_or_default(value: &str) -> String {
    match value.trim() {
        "floating" => "floating".into(),
        _ => "island".into(),
    }
}

fn default_placement() -> String {
    "island".into()
}

/// A settings.json's `placement`, normalised: `""` and anything unknown become
/// "island" rather than a placement neither surface draws in.
fn placement_field<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = String::deserialize(deserializer).unwrap_or_default();
    Ok(placement_or_default(&raw))
}

/// One track's words, as LRCLIB has them. Both may be there; `synced` is
/// preferred and `plain` is the fallback.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Lyrics {
    /// The LRC text, timestamps and all.
    pub synced: Option<String>,
    /// The words with no timing.
    pub plain: Option<String>,
    /// LRCLIB matched this track exactly; false for a search's best guess.
    pub exact: bool,
}

impl Lyrics {
    fn is_empty(&self) -> bool {
        self.synced.as_deref().is_none_or(str::is_empty) && self.plain.as_deref().is_none_or(str::is_empty)
    }
}

fn page_url(app: &AppHandle) -> WebviewUrl {
    #[cfg(dev)]
    if let Some(mut base) = app.config().build.dev_url.clone() {
        base.set_path("/lyrics.html");
        return WebviewUrl::External(base);
    }
    let _ = app;
    WebviewUrl::App("lyrics.html".into())
}

/// Creates the overlay's window, hidden. Before the island, for WebView2's
/// sake (see create_settings_window in lib.rs). The preference decides whether
/// it is shown at launch.
pub fn setup(app: &AppHandle) {
    let (pref, screen, size) = {
        let Some(shared) = app.try_state::<crate::Shared>() else { return };
        let s = shared.settings.lock().unwrap();
        (s.lyrics.clone(), s.screen.clone(), (s.lyrics_width, s.lyrics_height))
    };
    let mut builder = WebviewWindowBuilder::new(app, WINDOW_LABEL, page_url(app))
        .additional_browser_args(crate::BROWSER_ARGS)
        .title("Miku lyrics")
        .inner_size(size.0, size.1)
        // GTK will not go below its natural size on a non-resizable window
        // (island::apply_geometry has the same note).
        .resizable(cfg!(target_os = "linux"))
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible_on_all_workspaces(true)
        .maximizable(false)
        .minimizable(false)
        .closable(false)
        // The page drags the window itself (core:drag-region): nothing to drop.
        .disable_drag_drop_handler()
        .visible(false);
    // Windows parks it like the pill: a hidden WebView2 window it can place
    // again is simpler than one that is never placed at all.
    if cfg!(windows) {
        builder = builder.position(PARKED.0, PARKED.1);
    }
    match builder.build() {
        Ok(win) => {
            // The remembered spot, whether or not the card is up yet: a drag
            // that only lands the window when it is first shown would lose it.
            place(app, &win, pref.spot, &screen);
            let see_through = app
                .try_state::<crate::Shared>()
                .is_some_and(|s| s.settings.lock().unwrap().lyrics_transparent);
            if !see_through {
                crate::apply_glass(&win);
            }
            crate::platform::round_corners(&win);
            // The window only appears where the words are drawn in it: in the
            // island, the top pill follows the same Music events instead.
            if pref.shown && pref.placement == "floating" {
                show_window(app, true, pref.spot.as_ref(), &screen);
            }
            // Dragging it (the page's own drag region) is a window move: that
            // is where the spot comes from, on both systems.
            let moved = app.clone();
            win.on_window_event(move |event| {
                if let tauri::WindowEvent::Moved(pos) = event {
                    on_moved(&moved, pos.x, pos.y);
                }
            });
            spawn_spot_saver(app.clone());
        }
        Err(err) => crate::log::line(format!("lyrics window failed: {err}")),
    }
}

pub fn window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window(WINDOW_LABEL)
}

/// Puts the window at the remembered spot, or at the bottom centre of the
/// display the island lives on. A saved spot no longer on any display (it was
/// unplugged) falls back the same way.
fn place(app: &AppHandle, win: &WebviewWindow, spot: Option<(f64, f64)>, screen: &str) {
    let Some((x, y)) = spot.filter(|&(x, y)| on_some_display(app, win, x, y)).or_else(|| default_spot(app, win, screen)) else {
        return;
    };
    let _ = win.set_position(tauri::PhysicalPosition::new(x.round() as i32, y.round() as i32));
}

fn on_some_display(app: &AppHandle, win: &WebviewWindow, x: f64, y: f64) -> bool {
    let Ok(size) = win.outer_size() else { return false };
    let Ok(monitors) = app.available_monitors() else { return false };
    // A sliver of the window on a display is enough: the user put it there.
    monitors.iter().any(|m| {
        let p = m.position();
        let s = m.size();
        let right = x + size.width as f64;
        let bottom = y + size.height as f64;
        right > p.x as f64 && x < (p.x + s.width as i32) as f64 && bottom > p.y as f64 && y < (p.y + s.height as i32) as f64
    })
}

fn default_spot(app: &AppHandle, win: &WebviewWindow, screen: &str) -> Option<(f64, f64)> {
    let monitor = crate::island::target_monitor(app, screen)?;
    let scale = monitor.scale_factor();
    let p = monitor.position();
    let s = monitor.size();
    let w = win.outer_size().ok().map(|s| s.width as f64).unwrap_or(WIDTH * scale);
    let h = win.outer_size().ok().map(|s| s.height as f64).unwrap_or(HEIGHT * scale);
    let x = p.x as f64 + (s.width as f64 - w) / 2.0;
    let y = p.y as f64 + s.height as f64 - h - MARGIN * scale;
    Some((x.max(p.x as f64), y.max(p.y as f64)))
}

fn show_window(app: &AppHandle, show: bool, spot: Option<&(f64, f64)>, screen: &str) {
    let Some(win) = window(app) else { return };
    // In the island, the floating window must not appear even when lyrics are on:
    // `lyrics.shown` is the master switch, `placement` says which surface draws.
    let in_island = app
        .try_state::<crate::Shared>()
        .is_some_and(|s| s.settings.lock().unwrap().lyrics.placement != "floating");
    let show = show && !in_island;
    let w = win.clone();
    let app2 = app.clone();
    let spot = spot.copied();
    let screen = screen.to_string();
    let moved = move || {
        if show {
            if let Some(spot) = spot {
                place(&app2, &w, Some(spot), &screen);
            }
            let _ = w.show();
            let _ = w.set_always_on_top(true);
        } else if cfg!(windows) {
            let _ = w.set_position(tauri::PhysicalPosition::new(PARKED.0, PARKED.1));
        } else {
            let _ = w.hide();
        }
    };
    // On Linux the window has to be realized on the main thread.
    if app.run_on_main_thread(moved).is_err() {
        let _ = win.is_visible();
    }
}

/// Hides the card because the music stopped, without touching the switch in
/// Settings: the overlay comes back on the next song. `lyrics_set_visible`
/// stays the user's own control.
#[tauri::command]
pub fn lyrics_auto_hide(app: AppHandle) {
    let (spot, screen) = {
        let Some(shared) = app.try_state::<crate::Shared>() else { return };
        let s = shared.settings.lock().unwrap();
        (s.lyrics.spot, s.screen.clone())
    };
    show_window(&app, false, spot.as_ref(), &screen);
    if let Some(win) = window(&app) {
        let _ = tauri::Emitter::emit(&win, "lyrics-shown", false);
    }
}

/// Puts the card back on screen for a song starting, likewise without touching
/// the switch.
#[tauri::command]
pub fn lyrics_auto_show(app: AppHandle) {
    let (spot, screen) = {
        let Some(shared) = app.try_state::<crate::Shared>() else { return };
        let s = shared.settings.lock().unwrap();
        (s.lyrics.spot, s.screen.clone())
    };
    crate::settings::declare_music_pill(&app);
    show_window(&app, true, spot.as_ref(), &screen);
    if let Some(win) = window(&app) {
        let _ = tauri::Emitter::emit(&win, "lyrics-shown", true);
    }
}

/// The card's look, changed from its own right-click menu. Only these fields
/// are written: the overlay knows nothing of the rest of Settings, and sending
/// a whole `Settings` back from it would reset everything else.
#[tauri::command]
pub fn lyrics_set_look(
    app: AppHandle,
    opacity: Option<f64>,
    font_size: Option<f64>,
    text_color: Option<String>,
    background: Option<String>,
    width: Option<f64>,
    height: Option<f64>,
    locked: Option<bool>,
    click_through: Option<bool>,
    romanize: Option<bool>,
    show_miku: Option<bool>,
    show_cover: Option<bool>,
    transparent: Option<bool>,
) {
    let (changed, snapshot) = {
        let Some(shared) = app.try_state::<crate::Shared>() else { return };
        let mut s = shared.settings.lock().unwrap();
        let clamp = |v: f64, lo: f64, hi: f64| if v.is_finite() { v.clamp(lo, hi) } else { lo };
        let mut changed = false;
        if let Some(v) = opacity {
            s.lyrics_opacity = clamp(v, 0.0, 1.0);
            changed = true;
        }
        if let Some(v) = font_size {
            s.lyrics_font_size = clamp(v, 10.0, 40.0);
            changed = true;
        }
        if let Some(v) = text_color.filter(|c| is_hex_color(c)) {
            s.lyrics_text_color = v;
            changed = true;
        }
        if let Some(v) = background.filter(|c| is_hex_color(c)) {
            s.lyrics_background = v;
            changed = true;
        }
        if let Some(v) = width {
            s.lyrics_width = clamp(v, 200.0, 900.0);
            changed = true;
        }
        if let Some(v) = height {
            s.lyrics_height = clamp(v, 90.0, 400.0);
            changed = true;
        }
        if let Some(v) = locked {
            s.lyrics_locked = v;
            changed = true;
        }
        if let Some(v) = click_through {
            s.lyrics_click_through = v;
            changed = true;
        }
        if let Some(v) = romanize {
            s.lyrics_romanize = v;
            changed = true;
        }
        if let Some(v) = show_miku {
            s.lyrics_show_miku = v;
            changed = true;
        }
        if let Some(v) = show_cover {
            s.lyrics_show_cover = v;
            changed = true;
        }
        if let Some(v) = transparent {
            s.lyrics_transparent = v;
            changed = true;
        }
        if !changed {
            return;
        }
        (true, s.clone())
    };
    if changed {
        if let (Some(clear), Some(win)) = (transparent, window(&app)) {
            set_glass(&win, !clear);
        }
        crate::settings::save_soon(&app);
        // Every window hears the change, the overlay included: it repaints.
        let _ = tauri::Emitter::emit(&app, "settings-changed", &snapshot);
    }
}

/// Acrylic behind the card, or nothing at all (the transparent card).
fn set_glass(win: &WebviewWindow, on: bool) {
    if on {
        crate::apply_glass(win);
    } else {
        let _ = win.set_effects(None::<tauri::utils::config::WindowEffectsConfig>);
    }
    // Turning the effect on or off brings DWM's shadow and border back: none.
    crate::platform::round_corners(win);
}

/// `#RRGGBB`, the only shape a colour reaches the page as.
fn is_hex_color(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 7 && bytes[0] == b'#' && bytes[1..].iter().all(u8::is_ascii_hexdigit)
}

/// Where the card stood before its menu pushed it up to stay on the screen.
/// While this is set, the window's moves are ours and are not remembered.
static BEFORE_MENU: Mutex<Option<(i32, i32)>> = Mutex::new(None);

/// The top-left that keeps a window of `size` inside the area starting at `at`.
/// One larger than the area sits at its start.
fn inside(pos: (i32, i32), size: (i32, i32), at: (i32, i32), area: (i32, i32)) -> (i32, i32) {
    let axis = |p: i32, len: i32, start: i32, room: i32| p.min(start + room - len).max(start);
    (axis(pos.0, size.0, at.0, area.0), axis(pos.1, size.1, at.1, area.1))
}

/// Grows or shrinks the window for a moment — the right-click menu needs more
/// room than the card — without touching the card's saved size or spot.
#[tauri::command]
pub fn lyrics_window_size(app: AppHandle, width: f64, height: f64, menu: bool) {
    let Some(win) = window(&app) else { return };
    let w = if width.is_finite() { width.clamp(200.0, 900.0) } else { 420.0 };
    let mut h = if height.is_finite() { height.clamp(40.0, 900.0) } else { 170.0 };
    let w2 = win.clone();
    let _ = app.run_on_main_thread(move || {
        let Ok(mut pos) = w2.outer_position() else { return };
        let mut before = BEFORE_MENU.lock().unwrap();
        if let (false, Some((x, y))) = (menu, *before) {
            pos = tauri::PhysicalPosition::new(x, y);
        }
        if let (true, Ok(Some(monitor))) = (menu, w2.current_monitor()) {
            let scale = monitor.scale_factor();
            let area = monitor.work_area();
            // A screen shorter than the menu: the list scrolls instead.
            h = h.min(area.size.height as f64 / scale);
            let size = ((w * scale).round() as i32, (h * scale).round() as i32);
            let fit = inside((pos.x, pos.y), size, (area.position.x, area.position.y), (area.size.width as i32, area.size.height as i32));
            if fit != (pos.x, pos.y) {
                before.get_or_insert((pos.x, pos.y));
                pos = tauri::PhysicalPosition::new(fit.0, fit.1);
            }
        }
        let back = !menu && before.is_some();
        // Unlocked before the calls below: they raise `Moved`, which reads it.
        drop(before);
        let _ = w2.set_size(tauri::LogicalSize::new(w, h));
        let _ = w2.set_position(pos);
        if back {
            *BEFORE_MENU.lock().unwrap() = None;
        }
    });
}

/// Changes where lyrics are drawn while preserving visibility and floating spot.
#[tauri::command]
pub fn lyrics_set_placement(app: AppHandle, placement: String) {
    let placement = if placement == "floating" { "floating" } else { "island" };
    let Some(shared) = app.try_state::<crate::Shared>() else { return };
    let (snapshot, spot, screen) = {
        let mut s = shared.settings.lock().unwrap();
        if s.lyrics.placement == placement { return; }
        s.lyrics.placement = placement.to_string();
        (s.clone(), s.lyrics.spot, s.screen.clone())
    };
    crate::settings::save_soon(&app);
    // The floating window follows at once: shown for "floating", parked for "island".
    show_window(&app, snapshot.lyrics.shown, spot.as_ref(), &screen);
    let _ = tauri::Emitter::emit(&app, "settings-changed", &snapshot);
}

/// Settings' switch, and what the overlay reports for itself.
#[tauri::command]
pub fn lyrics_set_visible(app: AppHandle, visible: bool) {
    // The overlay is dumb: it draws whatever the `spotify` events carry, and
    // those only come while the Music pill is declared. Turning the lyrics on
    // therefore declares it too, or the overlay would be a blank strip.
    if visible {
        crate::settings::declare_music_pill(&app);
    }
    // Showing puts it back where the user left it; hiding keeps that spot.
    let (spot, screen, snapshot) = {
        let Some(shared) = app.try_state::<crate::Shared>() else { return };
        let mut s = shared.settings.lock().unwrap();
        s.lyrics.shown = visible;
        let spot = s.lyrics.spot;
        let screen = s.screen.clone();
        let snapshot = s.clone();
        drop(s);
        crate::settings::save_soon(&app);
        (spot, screen, snapshot)
    };
    // The island draws the words when lyrics live in the pill: it needs the switch.
    let _ = tauri::Emitter::emit(&app, "settings-changed", &snapshot);
    show_window(&app, visible, spot.as_ref(), &screen);
    // The page tells it whether to draw: a hidden window must cost nothing.
    if let Some(win) = window(&app) {
        let _ = tauri::Emitter::emit(&win, "lyrics-visible", visible);
    }
}

/// The overlay's preferences as its page reads them, for its first frame.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LyricsPrefsView {
    pub romanize: bool,
    pub show_original: bool,
    pub placement: String,
    /// Whether ordinary browser videos may open the card (Settings → General).
    pub videos: bool,
    /// The card's dressing: see `LyricsPref`.
    pub opacity: f64,
    pub font_size: f64,
    pub text_color: String,
    pub background: String,
    pub locked: bool,
    pub click_through: bool,
    pub show_miku: bool,
    pub show_cover: bool,
    pub transparent: bool,
    pub romaji_langs: Vec<String>,
}

impl LyricsPrefsView {
    fn of(romanize: bool, show_original: bool, s: &crate::settings::Settings) -> Self {
        Self {
            romanize,
            show_original,
            placement: s.lyrics.placement.clone(),
            videos: s.lyrics_videos,
            opacity: s.lyrics_opacity,
            font_size: s.lyrics_font_size,
            text_color: s.lyrics_text_color.clone(),
            background: s.lyrics_background.clone(),
            locked: s.lyrics_locked,
            click_through: s.lyrics_click_through,
            show_miku: s.lyrics_show_miku,
            show_cover: s.lyrics_show_cover,
            transparent: s.lyrics_transparent,
            romaji_langs: s.lyrics_romaji_langs.clone(),
        }
    }
}

/// The page's copy of the preferences, so a window that has just opened does
/// not have to wait for the next settings change to draw right.
#[tauri::command]
pub fn lyrics_prefs(app: AppHandle) -> LyricsPrefsView {
    app.try_state::<crate::Shared>()
        .map(|shared| {
            let s = shared.settings.lock().unwrap();
            LyricsPrefsView::of(s.lyrics_romanize, s.lyrics_show_original, &s)
        })
        .unwrap_or_else(|| {
            let d = crate::settings::Settings::default();
            LyricsPrefsView::of(true, true, &d)
        })
}

/// Applies a new size to the overlay's window, keeping its top-left corner.
#[tauri::command]
pub fn lyrics_resize(app: AppHandle, width: f64, height: f64) {
    let clamp = |v: f64, lo: f64, hi: f64, fallback: f64| if v.is_finite() { v.clamp(lo, hi) } else { fallback };
    let (w, h) = (clamp(width, 200.0, 900.0, 420.0), clamp(height, 90.0, 400.0, 160.0));
    let (spot, screen) = {
        let Some(shared) = app.try_state::<crate::Shared>() else { return };
        let mut s = shared.settings.lock().unwrap();
        if (s.lyrics_width - w).abs() < f64::EPSILON && (s.lyrics_height - h).abs() < f64::EPSILON {
            return;
        }
        s.lyrics_width = w;
        s.lyrics_height = h;
        let out = (s.lyrics.spot, s.screen.clone());
        drop(s);
        out
    };
    crate::settings::save_soon(&app);
    let Some(win) = window(&app) else { return };
    let app2 = app.clone();
    let w2 = win.clone();
    let _ = app.run_on_main_thread(move || {
        let _ = w2.set_size(tauri::LogicalSize::new(w, h));
        // Keep it where the user put it rather than letting it drift.
        place(&app2, &w2, spot, &screen);
    });
}

/// Whether the overlay is on, for the page's first frame.
#[tauri::command]
pub fn lyrics_visible(app: AppHandle) -> bool {
    app.try_state::<crate::Shared>()
        .is_some_and(|s| s.settings.lock().unwrap().lyrics.shown)
}

/// Bumped by every move, so the saver thread can tell a drag is over. The
/// paired condvar wakes it only when there is something new to look at.
static MOVED: Mutex<u64> = Mutex::new(0);
static MOVED_NOW: Condvar = Condvar::new();

/// Where the user left it. A `Moved` event comes for every pixel of a drag and
/// each save is the whole settings file, so the spot is kept in memory at once
/// and written 600 ms after the window stops moving, by one thread.
fn on_moved(app: &AppHandle, x: i32, y: i32) {
    // Parking a hidden window is a move too, and so is the first placement:
    // only where the user left a window they can see is worth keeping.
    if (x as f64, y as f64) == PARKED || BEFORE_MENU.lock().unwrap().is_some() {
        return;
    }
    if !window(app).and_then(|w| w.is_visible().ok()).unwrap_or(false) {
        return;
    }
    let Some(shared) = app.try_state::<crate::Shared>() else { return };
    {
        let mut s = shared.settings.lock().unwrap();
        if s.lyrics.spot == Some((x as f64, y as f64)) {
            return;
        }
        s.lyrics.spot = Some((x as f64, y as f64));
    }
    *MOVED.lock().unwrap() += 1;
    MOVED_NOW.notify_all();
}

/// Started with the window: writes the spot once the drag settles.
fn spawn_spot_saver(app: AppHandle) {
    std::thread::Builder::new()
        .name("kanon-lyrics-spot".into())
        .spawn(move || {
            let mut written = 0;
            loop {
                let mut seen = MOVED.lock().unwrap();
                while *seen == written {
                    // Nothing pending: sleep until the window moves again.
                    seen = MOVED_NOW
                        .wait_timeout(seen, Duration::from_secs(3600))
                        .unwrap()
                        .0;
                }
                let pending = *seen;
                // Two looks in a row without a move: the drag is over.
                let mut quiet = true;
                for _ in 0..2 {
                    let (next, result) =
                        MOVED_NOW.wait_timeout(seen, Duration::from_millis(300)).unwrap();
                    seen = next;
                    if !result.timed_out() || *seen != pending {
                        quiet = false;
                        break;
                    }
                }
                if quiet {
                    written = pending;
                    drop(seen);
                    remember(&app, |_| {});
                }
            }
        })
        .ok();
}

fn remember(app: &AppHandle, change: impl FnOnce(&mut LyricsPref)) {
    let Some(shared) = app.try_state::<crate::Shared>() else { return };
    {
        let mut s = shared.settings.lock().unwrap();
        change(&mut s.lyrics);
    }
    crate::settings::save_soon(app);
}

// ── The words ─────────────────────────────────────────────────────────────────

/// The lyrics of a track, asked of LRCLIB. `None` when it has none: the
/// overlay then says so quietly instead of showing the previous song's words.
/// `busy: true` means the service could not answer at all: the page must not
/// remember that as "this song has no words", or a busy minute would hide the
/// song's lyrics for a week.
#[derive(Serialize, Clone, Debug, Default)]
pub struct LyricsAnswer {
    #[serde(flatten)]
    pub lyrics: Lyrics,
    /// NetEase's word-timed lines (yrc), when it was asked and had them.
    pub words: Option<String>,
    pub busy: bool,
    /// The record a search picked these words from, when one did. A browser now
    /// and then reports a document title instead of a song's, and the window
    /// checks a guessed answer against the record's own length before it shows
    /// it (`lyrics/fetch.ts`): words from a record of another length belong to
    /// another song.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub record: Option<LyricsRecord>,
}

/// The record a search answered with: the name it carries, its credit line, and
/// how long it plays.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LyricsRecord {
    pub track_name: String,
    pub artist_name: String,
    /// The record's own length, when it has one.
    pub duration: Option<f64>,
}

#[tauri::command]
pub async fn lyrics_fetch(app: AppHandle, artist: String, title: String, album: String, duration: f64) -> Option<LyricsAnswer> {
    let artist = artist.trim().to_string();
    let title = title.trim().to_string();
    if title.is_empty() {
        return None;
    }
    let album = album.trim().to_string();
    // A browser whose page has not set its media session reports the document
    // title instead of a song's name, and no artist at all: "(451) YouTube" is a
    // tab with four hundred notifications waiting, and a feed of Shorts, an ad
    // or a page that is still loading reports the same shape of thing. It names
    // a site, not a song — asking about it finds whatever record happens to
    // carry one of its words, which is how a rap song called "YouTube" came to
    // play its words over a game video. Nothing is asked, and the answer is "no
    // words", which the window remembers, so the tab is not asked again.
    if artist.is_empty() && site_title(&title) {
        return Some(LyricsAnswer::default());
    }
    // A browser reports the video's title as it is: "(Official Music Video)",
    // "[Lyrics]", "【MV】". LRCLIB has the song's name only, so the tags are
    // stripped before anything is asked.
    let clean = clean_query(&title).unwrap_or_else(|| title.clone());
    // A Korean, Japanese or Chinese name means a song sung in that script: a
    // record in English is somebody's translation, not the words being sung.
    let hint = Script::of(&format!("{artist} {title}"));
    let fits = |lyrics: &Lyrics| hint.is_none_or(|h| h.in_lyrics(lyrics));

    // A browser's title is the video's own, and the services know the song, not
    // the wrapper: 『鳴潮』先取ラジオEP3.0──モーニエ「Unwritten in the Stars(星々に
    // 触れられるなら)」 is "Unwritten in the Stars" to them, and 《予以明日的花束
    // A Bouquet for Tomorrow》 is either of its two names. The exact name is
    // asked first, then the names the title hid inside its runs of Latin and of
    // CJK, and the one a "who sings it : song" title puts after the colon — each
    // candidate runs the whole chain below. Every candidate but the first is a
    // guess at the name, dug out of a wrapper, so each of those has to be vouched
    // for by the record's length as well: a song of that name by the same artist
    // is very often another song — "Goddess of Victory" is 3:09 on an album whose
    // "Call my name, Again" runs 4:39.
    let mut candidates = vec![clean.clone()];
    for run in title_runs(&clean) {
        if !candidates.contains(&run) {
            candidates.push(run);
        }
    }
    if let Some(song) = after_colon(&clean) {
        if !candidates.contains(&song) {
            candidates.push(song);
        }
    }

    let netease = app
        .try_state::<crate::Shared>()
        .is_some_and(|shared| shared.settings.lock().unwrap().lyrics_netease);
    let mut busy = false;
    // A record that names the song but sings it in another script — a
    // translation, or the English version of a game song — is kept for the end,
    // in case nothing better is found.
    let mut fallback: Option<Lyrics> = None;
    for candidate in &candidates {
        // The candidate the track's own title is; the rest were dug out of it.
        let whole = candidate == &clean;
        // 0. NetEase, when the user turned it on: words timed one by one.
        if netease {
            if let Some((lyrics, words)) = netease_song(&artist, candidate, duration, whole).await {
                if fits(&lyrics) {
                    return Some(LyricsAnswer { lyrics, words, busy: false, record: None });
                }
                fallback.get_or_insert(lyrics);
            }
        }

        // 1. An exact match, when the track's details line up. In the wrong
        // script it is only kept in case the search finds nothing better.
        match get_exact(&artist, candidate, &album, duration).await {
            Answer::Found(json) => {
                let lyrics = from_record(&json, true);
                if !lyrics.is_empty() {
                    if fits(&lyrics) {
                        return Some(LyricsAnswer { lyrics, words: None, busy: false, record: None });
                    }
                    fallback.get_or_insert(lyrics);
                }
            }
            Answer::Busy => busy = true,
            Answer::None => {}
        }

        // 2. and 3. A search, twice: with the artist, then without it — a
        // browser often reports the channel's name ("VEVO", "… - Topic") as the
        // artist, which finds nothing.
        let mut queries: Vec<String> = Vec::new();
        if !artist.is_empty() {
            queries.push(format!("{artist} {candidate}"));
        }
        if !queries.iter().any(|q| q == candidate) {
            queries.push(candidate.clone());
        }
        for query in &queries {
            let Some(records) = search(query).await else {
                busy = true;
                continue;
            };
            if let Some((lyrics, record)) = best_record(&records, duration, &artist, candidate, hint, whole) {
                if fits(&lyrics) {
                    return Some(LyricsAnswer { lyrics, words: None, busy: false, record: Some(record) });
                }
                fallback.get_or_insert(lyrics);
            }
        }
    }
    if let Some(lyrics) = fallback {
        return Some(LyricsAnswer { lyrics, words: None, busy: false, record: None });
    }
    Some(LyricsAnswer { lyrics: Lyrics::default(), words: None, busy, record: None })
}

/// The names a mixed title hides: the runs of Latin letters and of CJK it
/// carries, the ones inside quotation marks first. 『鳴潮』先取ラジオEP3.0──モーニ
/// エ「Unwritten in the Stars(星々に触れられるなら)」 hides "Unwritten in the Stars";
/// 《予以明日的花束 A Bouquet for Tomorrow》 hides each of its two names in its
/// own script; Wuthering Waves EP3.1 - Aemeath - "Paper Plane" hides the song
/// inside the quotes, where the longest bare run would only find the channel's
/// name. The wrapper's own tokens — EP3.0, a channel's 鳴潮 — are too short to
/// be a name.
fn title_runs(title: &str) -> Vec<String> {
    /// Latin (the stuff of Western names, spaces and apostrophes between the
    /// words), CJK, or neither — anything else cuts a run. 々 rides along with
    /// the han it repeats.
    fn class(c: char) -> Option<bool> {
        if c.is_ascii_alphabetic() || c == ' ' || c == '\'' {
            Some(true)
        } else if matches!(c as u32, 0x3005..=0x3007 | 0x3040..=0x30FF | 0x3400..=0x9FFF | 0xAC00..=0xD7A3) {
            Some(false)
        } else {
            None
        }
    }
    // The mark a title opens a quoted name with, and the one it closes it
    // with. Square brackets stay out: "[wuwa song full Lily]" is a tag, not a
    // name.
    let opens = |c: Option<char>| matches!(c, Some('"' | '“' | '「' | '『' | '《'));
    let closes = |c: Option<char>| matches!(c, Some('"' | '”' | '」' | '』' | '》'));
    let mut runs: Vec<(bool, usize, usize)> = Vec::new();
    let mut start: Option<usize> = None;
    let mut latin = false;
    for (at, c) in title.char_indices() {
        match class(c) {
            Some(kind) => {
                if start.is_some_and(|s| latin != kind) {
                    runs.push((latin, start.unwrap(), at));
                    start = None;
                }
                if start.is_none() {
                    start = Some(at);
                    latin = kind;
                }
            }
            None => {
                if let Some(s) = start.take() {
                    runs.push((latin, s, at));
                }
            }
        }
    }
    if let Some(s) = start {
        runs.push((latin, s, title.len()));
    }
    let quoted = |s: usize, e: usize| opens(title[..s].chars().next_back()) || closes(title[e..].chars().next());
    let longest = |want_latin: bool, want_quoted: Option<bool>| {
        runs.iter()
            .filter(|(is_latin, s, e)| {
                *is_latin == want_latin
                    && want_quoted.is_none_or(|q| quoted(*s, *e) == q)
            })
            .map(|(_, s, e)| title[*s..*e].trim().to_string())
            .filter(|text| text.chars().count() >= if want_latin { 6 } else { 3 })
            // A site's own name is never a song's: the run a page's document
            // title leaves behind — "(451) YouTube" hides "YouTube" — would
            // otherwise be asked about, and a record named after the site is
            // some other song entirely.
            .filter(|text| !site_title(text))
            .max_by_key(|text| text.chars().count())
    };
    // A quoted Latin name first — it is the song's own — then the longest bare
    // one; the CJK names are asked by their longest run, which in a wrapped
    // title is the song's name, its alias in the other script.
    let mut out = Vec::new();
    for picked in [longest(true, Some(true)), longest(true, Some(false)), longest(false, None)] {
        if let Some(text) = picked {
            if !out.contains(&text) {
                out.push(text);
            }
        }
    }
    out
}

/// The writing system a name or a song is in, for the scripts a translation
/// would replace. Hangul and kana each say one language; Han alone may be
/// Chinese or Japanese, and is matched as Han.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Script {
    Hangul,
    Kana,
    Han,
}

impl Script {
    fn of_char(c: char) -> Option<Self> {
        match c as u32 {
            0xAC00..=0xD7A3 | 0x1100..=0x11FF | 0x3130..=0x318F => Some(Self::Hangul),
            0x3040..=0x30FF => Some(Self::Kana),
            0x4E00..=0x9FFF => Some(Self::Han),
            _ => None,
        }
    }

    /// The script a text is written in, Hangul and kana before Han (a Japanese
    /// name mixes kana and kanji).
    fn of(text: &str) -> Option<Self> {
        let found: Vec<Self> = text.chars().filter_map(Self::of_char).collect();
        [Self::Hangul, Self::Kana, Self::Han].into_iter().find(|s| found.contains(s))
    }

    fn in_text(self, text: &str) -> bool {
        // Japanese words carry kanji as well as kana: a Kana hint takes either.
        text.chars().filter_map(Self::of_char).any(|s| s == self || (self == Self::Kana && s == Self::Han))
    }

    fn in_lyrics(self, lyrics: &Lyrics) -> bool {
        [&lyrics.synced, &lyrics.plain].into_iter().flatten().any(|t| self.in_text(t))
    }
}

/// "연애의 조건 (Love Options)" → ("연애의 조건", "Love Options"): a name and the
/// alias in its last bracket. `None` when there is no bracket.
fn bracket_parts(name: &str) -> Option<(String, String)> {
    let group = last_bracket(name)?;
    let outside = tidy(&format!("{}{}", &name[..group.start], &name[group.end..]));
    let inside = tidy(&name[group.inner.0..group.inner.1]);
    Some((outside, inside))
}

/// A record names this song: the same title, or one is the other's alias in
/// brackets (a Korean title with its English one). "Get Lucky (Remix)" is still
/// not "Get Lucky": only the bracket's own text counts as a name. An alias in
/// another script works both ways, though — NetEase files the song as
/// "Unwritten in the Stars（若能触及群星）", and that is "Unwritten in the Stars".
fn names_song(record: &str, title: &str) -> bool {
    same(record, title)
        || bracket_parts(record).is_some_and(|(outside, inner)| {
            same(&inner, title) || alias_name(&outside, &inner) && same(&outside, title)
        })
        || bracket_parts(title).is_some_and(|(outside, inner)| {
            same(&inner, record) || alias_name(&outside, &inner) && same(&outside, record)
        })
}

/// The version tags a bracket can carry in any script — not aliases, whatever
/// script each side is in: NetEase files the instrumental as
/// "予以明日的花束（Instrumental）".
const VERSION_TAGS: [&str; 12] = [
    "remix", "live", "instrumental", "acoustic", "cover", "karaoke", "demo", "edit",
    "ver", "version", "off", "vocal",
];

/// The bracket carries the name in another script — an alias, not a version
/// tag: "Unwritten in the Stars（若能触及群星）" is "Unwritten in the Stars", while
/// "(Remix)" and "（Instrumental）" stay excluded.
fn alias_name(outside: &str, inner: &str) -> bool {
    let tagged = inner.split_whitespace().any(|word| {
        let word = word.trim_matches(|c: char| !c.is_alphanumeric());
        VERSION_TAGS.iter().any(|tag| word.eq_ignore_ascii_case(tag))
    });
    if tagged {
        return false;
    }
    Script::of(inner).is_some() != Script::of(outside).is_some()
}

/// NetEase's word-timed lyrics for a track: its search, then the song's yrc.
/// The match is as strict as LRCLIB's: the very title, and its singer or
/// length. A record only the length vouches for — a stranger's song of nearly
/// the same name — is refused: it would sing for the wrong song. And a name dug
/// out of the wrapper (`whole` is false) is a guess at the title, so the length
/// has to vouch for that one as well.
async fn netease_song(artist: &str, title: &str, duration: f64, whole: bool) -> Option<(Lyrics, Option<String>)> {
    let mut url = Url::parse(&format!("{NETEASE}/cloudsearch/pc")).ok()?;
    let main = split_artists(artist).into_iter().next().unwrap_or_default();
    url.query_pairs_mut()
        .append_pair("s", &format!("{title} {main}"))
        .append_pair("type", "1")
        .append_pair("limit", "10");
    let Answer::Found(json) = get_json(url).await else { return None };
    let songs = json.pointer("/result/songs")?.as_array()?;
    let mut best: Option<((bool, i64), i64)> = None;
    for song in songs {
        let Some(id) = song.get("id").and_then(serde_json::Value::as_i64) else { continue };
        let text = |v: &serde_json::Value| v.as_str().map(str::to_string);
        let mut names: Vec<String> = song.get("name").and_then(text).into_iter().collect();
        for key in ["alia", "tns"] {
            if let Some(list) = song.get(key).and_then(serde_json::Value::as_array) {
                names.extend(list.iter().filter_map(text));
            }
        }
        if !names.iter().any(|n| names_song(n, title)) {
            continue;
        }
        // How the name matched matters as much as that it matched. The services
        // file a game song under its localized alias ("Unwritten in the Stars
        // （若能触及群星）"), and that is the same song, sung by the very artists;
        // a name matched as written with nobody credited speaks through the
        // length alone.
        let aliased = names.iter().any(|n| !same(n, title) && names_song(n, title));
        let credited = song.get("ar").and_then(serde_json::Value::as_array).is_some_and(|ar| {
            ar.iter()
                .filter_map(|a| a.get("name").and_then(serde_json::Value::as_str))
                .any(|a| artist_matches(a, artist))
        });
        let length = song.get("dt").and_then(serde_json::Value::as_f64).map(|ms| ms / 1000.0);
        let near = length.is_some_and(|l| duration > 0.0 && (l - duration).abs() <= 3.0);
        if !(credited || aliased || near) {
            continue;
        }
        // The candidate was dug out of the title rather than being the title, so
        // the name is a guess and only the length can confirm it.
        if !whole && !near {
            continue;
        }
        let points = i64::from(credited) * 2 + i64::from(aliased) + i64::from(near);
        let strong = credited || aliased;
        let rank = (strong, points);
        if best.is_none_or(|(top, _)| rank > top) {
            best = Some((rank, id));
        }
    }
    let ((strong, points), id) = best?;
    if !strong {
        return None;
    }
    let mut url = Url::parse(&format!("{NETEASE}/song/lyric")).ok()?;
    url.query_pairs_mut()
        .append_pair("id", &id.to_string())
        .append_pair("lv", "1")
        .append_pair("yv", "1");
    let Answer::Found(json) = get_json(url).await else { return None };
    let field = |key: &str| {
        json.pointer(&format!("/{key}/lyric"))
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    // The word-by-word sheet is a bonus: NetEase carries it for many songs and
    // not for others, and a line-timed lrc alone is still the song's own words.
    let lrc = field("lrc");
    let words = field("yrc");
    if lrc.is_none() && words.is_none() {
        return None;
    }
    Some((Lyrics { synced: lrc, plain: None, exact: points >= 2 }, words))
}

/// `/get`: one record, when artist and title (and album or length) all line up.
async fn get_exact(artist: &str, title: &str, album: &str, duration: f64) -> Answer {
    let Ok(mut url) = Url::parse(&format!("{LRCLIB}/get")) else { return Answer::None };
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("artist_name", artist);
        q.append_pair("track_name", title);
        if !album.is_empty() {
            q.append_pair("album_name", album);
        }
        if duration > 0.0 {
            q.append_pair("duration", &format!("{}", duration.round() as i64));
        }
    }
    get_json(url).await
}

/// `/search`: every record LRCLIB has for the words. `None` when it could not
/// answer at all, which the caller must not read as "no such song".
pub(crate) async fn search(query: &str) -> Option<Vec<serde_json::Value>> {
    let mut url = Url::parse(&format!("{LRCLIB}/search")).ok()?;
    url.query_pairs_mut().append_pair("q", query);
    match get_json(url).await {
        Answer::Found(json) => Some(json.as_array().cloned().unwrap_or_default()),
        Answer::None => Some(Vec::new()),
        Answer::Busy => None,
    }
}

/// The best of a search's records, not the first: LRCLIB returns covers and
/// karaoke takes first more often than it should, and a record whose length is
/// the track's own is the one that was playing.
fn best_record(
    records: &[serde_json::Value],
    duration: f64,
    artist: &str,
    title: &str,
    hint: Option<Script>,
    whole: bool,
) -> Option<(Lyrics, LyricsRecord)> {
    let mut best: Option<(i64, Lyrics, LyricsRecord)> = None;
    for record in records {
        // An instrumental has no words, so it is never the answer.
        if record.get("instrumental").and_then(serde_json::Value::as_bool) == Some(true) {
            continue;
        }
        let lyrics = from_record(record, false);
        if lyrics.is_empty() {
            continue;
        }
        let length = record.get("duration").and_then(serde_json::Value::as_f64);
        let named = record.get("trackName").and_then(serde_json::Value::as_str).is_some_and(|t| names_song(t, title));
        let credited = record.get("artistName").and_then(serde_json::Value::as_str).is_none_or(|a| artist_matches(a, artist));
        // A search returns whatever shares a word with the query: a Short or a
        // vlog titled anything finds some song. Only a record that names this
        // very title, and either its singer or its length, is this track.
        let near = length.is_some_and(|l| duration > 0.0 && (l - duration).abs() <= 3.0);
        if !named || !(credited || near) {
            continue;
        }
        // Nothing credited the record when the player named no artist — a
        // browser reporting a page's document title names nobody — so the
        // record's own length is the only thing left that can speak for the
        // track. Without it every record of the search is "this song".
        if artist.trim().is_empty() && !near {
            continue;
        }
        // A name dug out of a wrapper is a guess at the song, and a song of that
        // name by the same artist is very often another one: the album's title
        // theme, the character's theme, the translation. Only a record that also
        // plays as long as the track is this track.
        if !whole && !near {
            continue;
        }
        let mut points = score(&lyrics, length, duration, named && credited);
        // The words as sung beat a translation, even one credited exactly.
        if hint.is_some_and(|h| h.in_lyrics(&lyrics)) {
            points += 150;
        }
        // Strictly better, so a tie keeps the one LRCLIB ranked first.
        if best.as_ref().is_none_or(|(top, _, _)| points > *top) {
            let picked = LyricsRecord {
                track_name: record.get("trackName").and_then(serde_json::Value::as_str).unwrap_or_default().to_string(),
                artist_name: record.get("artistName").and_then(serde_json::Value::as_str).unwrap_or_default().to_string(),
                duration: length,
            };
            best = Some((points, lyrics, picked));
        }
    }
    best.map(|(_, lyrics, record)| (lyrics, record))
}

/// Two names are the same song's when they match ignoring case and the spacing
/// around punctuation: "Get Lucky" and "get lucky" are, "Get Lucky" and
/// "Get Lucky (Remix)" are not.
pub(crate) fn same(a: &str, b: &str) -> bool {
    fn normal(s: &str) -> String {
        s.chars()
            .filter(|c| c.is_alphanumeric())
            .flat_map(char::to_lowercase)
            .collect()
    }
    normal(a) == normal(b)
}

/// Does a record's credit line name the artist that is playing? Both sides are
/// a list — a record says "Calvin Harris, Dua Lipa", the player may say
/// "Calvin Harris" — so the lists are compared, not the strings: the first
/// artist of each must be the same person. That is what a track's own credit is
/// keyed on, and it is why a duet still earns the exact-match bonus.
pub(crate) fn artist_matches(record_artist: &str, playing_artist: &str) -> bool {
    // An empty artist is not a wildcard: a browser that has not been told what is
    // playing reports the page's document title with nobody named, and crediting
    // every record for it let the first record of a search that merely shared a
    // word with that title — a rap song called "YouTube", over a game video —
    // pass as this track's. With nothing to compare, the length is the only
    // credit there is, and `best_record` asks for that instead.
    if playing_artist.trim().is_empty() {
        return false;
    }
    match (split_artists(record_artist).first(), split_artists(playing_artist).first()) {
        // "BESTie(베스티)" is BESTie: a name with its alias in brackets is either.
        (Some(a), Some(b)) => {
            let names = |n: &str| {
                let mut all = vec![n.to_string()];
                if let Some((outside, inside)) = bracket_parts(n) {
                    all.extend([outside, inside]);
                }
                all
            };
            let theirs = names(a);
            names(b).iter().any(|x| !x.is_empty() && theirs.iter().any(|y| same(x, y)))
        }
        _ => false,
    }
}

/// A credit line as a list of names: "A, B & C", "A feat. B", "A ft. B" all
/// give the artist and their guests. A name like "Simon & Garfunkel" is not
/// split — a duo is one artist, and no separator inside a name is safe to cut
/// on. Only the guests are, and those are introduced by a word.
fn split_artists(credit: &str) -> Vec<String> {
    let mut parts: Vec<String> = vec![credit.trim().to_string()];
    // "feat." and "ft." introduce a guest wherever they appear; a comma before
    // them belongs to the separator, not the name.
    for marker in [" feat. ", " ft. ", " featuring "] {
        let lowered = parts[0].to_lowercase();
        if let Some(at) = lowered.find(marker) {
            if lowered.len() == parts[0].len() && parts[0].is_char_boundary(at) {
                let rest = parts[0][at + marker.len()..].trim().to_string();
                parts[0] = parts[0][..at].trim().trim_end_matches(',').trim().to_string();
                if !rest.is_empty() {
                    parts.push(rest);
                }
            }
        }
    }
    // A comma *between whole names* is a collaboration listing. Colons, "&" and
    // "x" are not: they sit inside names ("Simon & Garfunkel", "Charli xcx").
    let mut names = Vec::new();
    for part in parts {
        for piece in part.split(',') {
            let piece = piece.trim();
            if !piece.is_empty() {
                names.push(piece.to_string());
            }
        }
    }
    names
}

/// How well a record matches the track that played. Timed words beat plain
/// ones — the card follows a moment in the song — and a record whose length is
/// the track's own beats one that is a different version of it.
fn score(lyrics: &Lyrics, length: Option<f64>, duration: f64, exact: bool) -> i64 {
    let mut points = 0;
    // The record names the song and the singer as the track does: the strongest
    // signal there is, and worth more than every other one together.
    if exact {
        points += 100;
    }
    if lyrics.synced.as_deref().is_some_and(|s| !s.trim().is_empty()) {
        points += 25;
    }
    if lyrics.plain.as_deref().is_some_and(|s| !s.trim().is_empty()) {
        points += 10;
    }
    if let (Some(length), true) = (length, duration > 0.0) {
        // Three seconds is a different reading of the same recording; a whole
        // minute is another master, a live take, a cover.
        if (length - duration).abs() <= 3.0 {
            points += 50;
        }
    }
    points
}

/// "Song (Official Music Video) [Lyrics] 【MV】" → "Song". A bracket about the
/// release — a video, a lyric sheet, a live take — is dropped; a song whose own
/// name is in parentheses stays. The Mac's `short_title` already ran upstream,
/// so this is the long tail of what browsers and YouTube put in a title. So is
/// what follows a pipe: "Call my name, Again | GODDESS OF VICTORY: NIKKE OST" is
/// a song and the album it sits on, and searching the tail found the album's own
/// title theme — a different song of that name by the same artists.
fn clean_query(raw: &str) -> Option<String> {
    /// Words that say the bracket is about the release, not the song.
    const TAGS: [&str; 22] = [
        "official", "mv", "m/v", "video", "lyric", "lyrics", "lirik", "hd", "4k", "8k", "color coded",
        "han", "rom", "eng", "sub", "español", "live", "performance", "dance", "teaser", "shorts", "audio",
    ];

    let mut current = raw.split(['|', '｜']).next().unwrap_or(raw).trim().to_string();
    // Inside out, so "((Official Video))" and "Song (Live) (Official)" both go.
    while let Some(group) = last_bracket(&current) {
        let inner = current[group.inner.0..group.inner.1].to_lowercase();
        let rest = format!("{}{}", &current[..group.start], &current[group.end..]);
        let rest = tidy(&rest);
        // A tag is dropped; anything else, and the title is as it was from here.
        if !rest.is_empty() && TAGS.iter().any(|tag| mentions(&inner, tag)) {
            current = rest;
            continue;
        }
        break;
    }
    let cleaned = tidy(&current);
    if cleaned.is_empty() || cleaned == tidy(raw) {
        None
    } else {
        Some(cleaned)
    }
}

/// The words with single spaces: dropping a bracket leaves the space on either
/// side of it behind.
fn tidy(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The song a "who sings it : song" title names. A game's soundtrack puts the
/// performer — or the character, or the album — before a colon, and the services
/// file the record under the song alone: "Maria-n : Call my name, Again" is
/// "Call my name, Again". Nothing longer than a name is taken for a performer, so
/// an ordinary song with a colon in its title is left alone.
fn after_colon(title: &str) -> Option<String> {
    let (before, after) = title.split_once(':')?;
    let before = before.trim();
    let after = after.trim();
    if before.is_empty() || before.chars().count() > 32 || after.chars().count() < 2 {
        return None;
    }
    // A clock is not a performer: "4:33" names what it is on its own.
    if before.chars().all(|c| c.is_ascii_digit() || c.is_whitespace()) {
        return None;
    }
    Some(after.to_string())
}

/// Whether a title is a site naming itself rather than a song: "(451) YouTube"
/// is what a browser tab reports when the site has four hundred notifications
/// waiting and the page never set its media session, and "YouTube Music",
/// "Shorts" and the rest are the same kind of thing. A player reports these with
/// no artist at all, which is what `lyrics_fetch` checks before it trusts them.
fn site_title(title: &str) -> bool {
    const SITES: [&str; 6] = [
        "youtube",
        "youtube music",
        "youtube shorts",
        "youtube studio",
        "youtube kids",
        "shorts",
    ];
    let mut name = tidy(&title.to_lowercase());
    // The badge a tab wears while notifications wait: "(451) YouTube".
    if let Some(rest) = name.strip_prefix('(') {
        if let Some((count, tail)) = rest.split_once(')') {
            if !count.is_empty() && count.chars().all(|c| c.is_ascii_digit()) {
                name = tidy(tail);
            }
        }
    }
    SITES.contains(&name.as_str())
}

/// Whether a bracket's text names `tag`: a single word matches a whole word
/// ("mv" in "MV", not in "…mvp"), a tag with a space or a slash as it stands
/// ("color coded").
fn mentions(inner: &str, tag: &str) -> bool {
    if tag.chars().any(|c| !c.is_alphanumeric()) {
        return inner.contains(tag);
    }
    inner
        .split(|c: char| !c.is_alphanumeric())
        .any(|word| word == tag)
}

/// A bracketed group: where it starts and ends in the title, brackets
/// included, and the range of its contents. `(`…`)`, `[`…`]` and `【`…`】`
/// each close only on their own character, and the brackets are not one byte.
struct Group {
    start: usize,
    end: usize,
    inner: (usize, usize),
}

/// The last bracketed group in `s` whose brackets are its own: an unbalanced
/// "(" is not a group, and an empty "()" says nothing.
fn last_bracket(s: &str) -> Option<Group> {
    const PAIRS: [(char, char); 9] = [
        ('(', ')'),
        ('[', ']'),
        ('【', '】'),
        // The full-width and corner brackets a CJK title wraps its names and
        // its aliases in: "Unwritten in the Stars（若能触及群星）", 「MV」.
        ('（', '）'),
        ('「', '」'),
        ('『', '』'),
        // The quotation marks a YouTube title quotes a song's name with:
        // Wuthering Waves EP3.1 - Aemeath - "Paper Plane".
        ('"', '"'),
        ('“', '”'),
        ('《', '》'),
    ];
    let mut best: Option<Group> = None;
    for (open, close) in PAIRS {
        let open_len = open.len_utf8();
        let close_len = close.len_utf8();
        // Walk the opens of this shape, keeping the last one that closes.
        let mut from = 0;
        let mut found: Option<Group> = None;
        while let Some(open_rel) = s[from..].find(open) {
            let open_at = from + open_rel;
            let Some(close_rel) = s[open_at + open_len..].find(close) else { break };
            let close_at = open_at + open_len + close_rel;
            if close_at > open_at + open_len {
                found = Some(Group {
                    start: open_at,
                    end: close_at + close_len,
                    inner: (open_at + open_len, close_at),
                });
            }
            // Another open may sit inside this group: keep walking, the inner
            // one closes first and is the better group to look at.
            from = open_at + open_len;
        }
        if let Some(group) = found {
            if best.as_ref().is_none_or(|b| group.end > b.end) {
                best = Some(group);
            }
        }
    }
    best
}

/// One LRCLIB record → what the overlay draws.
fn from_record(record: &serde_json::Value, exact: bool) -> Lyrics {
    let text = |key: &str| {
        record
            .get(key)
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    Lyrics { synced: text("syncedLyrics"), plain: text("plainLyrics"), exact }
}

/// A JSON answer from LRCLIB. Only https, and only a public host: the address
/// is fixed here, but the check is what keeps a future edit from pointing it
/// at this machine or a private network.
/// What a call to LRCLIB came back with: a body, "no such song", or "could not
/// answer" (busy, offline, refused). The last one must never be remembered as
/// a missing song.
pub(crate) enum Answer {
    Found(serde_json::Value),
    None,
    Busy,
}

pub(crate) async fn get_json(url: Url) -> Answer {
    if !allowed(&url) {
        crate::log::line(format!("lyrics: refused {url}"));
        return Answer::None;
    }
    let client = crate::net::client(&url);
    // LRCLIB answers 503 "server busy" under load and 429 when it wants us to
    // slow down: both are "ask again", not "no such song".
    for attempt in 0..3u32 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(400 * u64::from(attempt))).await;
        }
        let response = match client
            .get(url.clone())
            .timeout(Duration::from_secs(8))
            .header("accept", "application/json")
            // LRCLIB asks that a client say who it is.
            .header("user-agent", concat!("Miku/", env!("CARGO_PKG_VERSION"), " (+https://github.com/findarata/kanon)"))
            .send()
            .await
        {
            Ok(r) => r,
            Err(err) => {
                // No words is not an error the user needs: the overlay says it has none.
                crate::log::line(format!("lyrics: {} unreachable: {err}", crate::net::host_for_log(&url)));
                return Answer::Busy;
            }
        };
        let status = response.status();
        if status.is_success() {
            let Ok(bytes) = crate::net::read_capped(response, MAX_LYRICS).await else { return Answer::Busy };
            return match serde_json::from_slice(&bytes) {
                Ok(v) => Answer::Found(v),
                Err(_) => Answer::Busy,
            };
        }
        // 404 is LRCLIB's "no such track", which is an ordinary answer.
        if status != reqwest::StatusCode::SERVICE_UNAVAILABLE && status != reqwest::StatusCode::TOO_MANY_REQUESTS {
            return Answer::None;
        }
        crate::log::line(format!("lyrics: {} busy ({status}), try {}", crate::net::host_for_log(&url), attempt + 1));
    }
    Answer::Busy
}

/// https only, and never this machine or a private network. The host is
/// resolved and every address refused unless it is public, which also stops a
/// public name pointing at 192.168.x.x.
fn allowed(url: &Url) -> bool {
    if url.scheme() != "https" || url.host_str().is_none_or(str::is_empty) {
        return false;
    }
    if crate::net::is_loopback_url(url) {
        return false;
    }
    public_host(url)
}

fn public_host(url: &Url) -> bool {
    use std::net::ToSocketAddrs;
    let Some(host) = url.host_str() else { return false };
    let Some(port) = url.port_or_known_default() else { return false };
    let Ok(addrs) = (host, port).to_socket_addrs() else { return false };
    let mut any = false;
    for addr in addrs {
        if !is_public(addr.ip()) {
            return false;
        }
        any = true;
    }
    any
}

/// A globally routable address: not loopback, private, link-local, shared
/// (CGNAT), documentation, benchmark, multicast or otherwise reserved.
fn is_public(ip: std::net::IpAddr) -> bool {
    use std::net::IpAddr;
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            !(v4.is_private()
                || v4.is_loopback()
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_documentation()
                || v4.is_multicast()
                || v4.is_unspecified()
                // 100.64.0.0/10, carrier-grade NAT
                || (o[0] == 100 && (64..128).contains(&o[1]))
                // 192.0.0.0/24 and 198.18.0.0/15, IETF and benchmarking
                || (o[0] == 192 && o[1] == 0 && o[2] == 0)
                || (o[0] == 198 && (o[1] == 18 || o[1] == 19))
                // 240.0.0.0/4, reserved
                || o[0] >= 240)
        }
        IpAddr::V6(v6) => {
            let seg = v6.segments();
            !(v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                // fc00::/7, unique local
                || (seg[0] & 0xfe00) == 0xfc00
                // fe80::/10, link-local
                || (seg[0] & 0xffc0) == 0xfe80
                // 2001:db8::/32, documentation
                || (seg[0] == 0x2001 && seg[1] == 0x0db8)
                || v6.to_ipv4_mapped().is_some_and(|v4| !is_public(std::net::IpAddr::V4(v4))))
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_menu_too_low_on_the_screen_moves_up_and_stays_inside() {
        let (at, area) = ((0, 0), (1920, 1040));
        assert_eq!(super::inside((100, 100), (420, 540), at, area), (100, 100));
        assert_eq!(super::inside((1800, 900), (420, 540), at, area), (1500, 500));
        assert_eq!(super::inside((-30, 10), (420, 1200), at, area), (0, 0));
    }

    use super::*;

    #[test]
    fn a_clean_query_strips_only_video_and_lirc_tags() {
        // The long tail of YouTube's own title: "Song (Official Music Video) [Lyrics]"
        assert_eq!(
            clean_query("Get Lucky - Radio Edit (Official Music Video) [Lyrics]"),
            Some("Get Lucky - Radio Edit".to_string())
        );
        // "Live" and "performance" are tags too: LRCLIB's record is the song's,
        // and a live take's own title would find nothing.
        assert_eq!(
            clean_query("Bohemian Rhapsody (Live at Wembley)"),
            Some("Bohemian Rhapsody".to_string())
        );
        // A bracket with no tag in it is the song's own: nothing is stripped,
        // which is what `None` says (the caller asks with the title as it is).
        assert_eq!(clean_query("Breathe Me [the song]"), None);
        assert_eq!(clean_query("Firework (Remastered)"), None);
        assert_eq!(clean_query("Song"), None);
        // A bracket that is only a tag strips down to the song's name.
        assert_eq!(
            clean_query("Prelude No. 7 in A major (Audio)"),
            Some("Prelude No. 7 in A major".to_string())
        );
        // Nothing left to ask about is no query at all.
        assert_eq!(clean_query("(Official MV)"), None);
        assert_eq!(clean_query("[Lyrics]"), None);
        assert_eq!(clean_query("【Video】"), None);
        // A space-separated phrase matches inside a bracketed group.
        assert_eq!(clean_query("Song (Color Coded Lyrics)"), Some("Song".to_string()));
        // A slash-separated tag also matches, and the song's own name survives.
        assert_eq!(
            clean_query("Video (M/V) — Take Me Home Country Roads"),
            Some("Video — Take Me Home Country Roads".to_string())
        );
        // Several tags in a row all go, innermost first.
        assert_eq!(clean_query("Song (Official Video) (HD) [4K]"), Some("Song".to_string()));
    }

    #[test]
    fn score_keeps_the_best_record_by_exact_then_synced_then_duration() {
        let synced = |s: &str| Some(s.to_string());
        let plain = |s: &str| Some(s.to_string());
        let empty = Lyrics::default();
        // Synced beats plain when duration is the same.
        assert!(score(&Lyrics { synced: synced("[00:12]hi"), plain: None, exact: false }, None, 0.0, false) > score(&empty, None, 0.0, false));
        assert!(score(&Lyrics { synced: synced("[00:12]hi"), plain: plain("hi"), exact: false }, None, 0.0, false) > score(&Lyrics { synced: None, plain: plain("hi"), exact: false }, None, 0.0, false));
        // A record whose length is the track's own beats one far from it.
        assert!(score(&Lyrics { synced: None, plain: plain("hi"), exact: false }, Some(60.0), 58.0, false) > score(&Lyrics { synced: None, plain: plain("hi"), exact: false }, Some(45.0), 58.0, false));
        // Three seconds or less is good, four seconds is not.
        assert!(score(&Lyrics { synced: None, plain: plain("hi"), exact: false }, Some(63.0), 60.0, false) > 0);
        assert_eq!(score(&Lyrics { synced: None, plain: plain("hi"), exact: false }, Some(64.0), 60.0, false), 10);
        // Plain-only is never zero: a cover with only plain words still helps.
        assert_eq!(score(&Lyrics { synced: None, plain: plain("hi"), exact: false }, None, 0.0, false), 10);
        // The track's own name and singer outweigh everything else together: a
        // plain, wrongly-timed record that names the song still wins.
        let named = Lyrics { synced: None, plain: plain("hi"), exact: false };
        assert!(score(&named, None, 0.0, true) > score(&Lyrics { synced: synced("[00:12]hi"), plain: plain("hi"), exact: false }, Some(60.0), 60.0, false));
        assert_eq!(score(&empty, None, 0.0, true), 100);
    }

    #[test]
    fn a_search_only_answers_for_the_very_title_and_its_singer_or_length() {
        let record = |track: &str, artist: &str, duration: f64| serde_json::json!({
            "trackName": track, "artistName": artist, "duration": duration,
            "syncedLyrics": "[00:01.00]la", "plainLyrics": "la",
        });
        // A Short: the search shares a word with its title, and that is all.
        let random = [record("Cooking Song", "Someone", 180.0), record("Quick Fact", "Band", 30.0)];
        assert_eq!(best_record(&random, 31.0, "Quick Fact Room", "That's an Insane Amount of Chili!", None, true), None);
        // The title alone is not enough either: another singer, another length.
        assert_eq!(best_record(&[record("Chili", "Other", 200.0)], 31.0, "Quick Fact Room", "Chili", None, true), None);
        // The title and the singer: the song, whatever version's length.
        assert!(best_record(&[record("Get Lucky", "Daft Punk", 369.0)], 248.0, "Daft Punk", "Get Lucky", None, true).is_some());
        // The title and the length, the artist being a channel's name: the song.
        assert!(best_record(&[record("Get Lucky", "Daft Punk", 248.0)], 249.0, "DaftPunkVEVO", "Get Lucky", None, true).is_some());
        // Nobody named as the singer — a browser reporting a page's document
        // title — so a record that names the title but is a different length is
        // some other song: this is the "YouTube" record that once played its
        // words over a game video.
        assert_eq!(best_record(&[record("YouTube", "Some Rapper", 196.0)], 33.0, "", "YouTube", None, true), None);
        // With the length to vouch for it, the same record is the track.
        assert!(best_record(&[record("YouTube", "Some Rapper", 196.0)], 196.0, "", "YouTube", None, true).is_some());
        // A name dug out of the title rather than the title itself — the album's
        // own name after a pipe — is credited to the same artists and is still
        // another song: "Goddess of Victory" (3:09) over "Call my name, Again"
        // (4:39). Only its length could say otherwise.
        assert_eq!(
            best_record(&[record("Goddess of Victory", "LEVEL NINE, Cosmograph", 189.0)], 279.0, "Cosmograph", "GODDESS OF VICTORY", None, false),
            None
        );
        assert!(
            best_record(&[record("Goddess of Victory", "LEVEL NINE, Cosmograph", 279.0)], 279.0, "Cosmograph", "GODDESS OF VICTORY", None, false).is_some()
        );
    }

    #[test]
    fn a_title_is_asked_about_without_its_release_tail() {
        // YouTube puts the album or the game after a pipe; the song is the head,
        // and searching the tail found the album's own title theme.
        assert_eq!(
            clean_query("Maria-n : Call my name, Again | GODDESS OF VICTORY: NIKKE OST").as_deref(),
            Some("Maria-n : Call my name, Again")
        );
        // A title with nothing to strip is left to the caller, as before.
        assert_eq!(clean_query("Get Lucky"), None);
        // Game songs name their performer before a colon; the record is filed
        // under the song alone. A colon inside an ordinary title is left alone.
        assert_eq!(after_colon("Maria-n : Call my name, Again").as_deref(), Some("Call my name, Again"));
        assert_eq!(after_colon("Spiral: From the Book of Saw").as_deref(), Some("From the Book of Saw"));
        assert_eq!(after_colon("4:33"), None);
        assert_eq!(after_colon("Get Lucky"), None);
    }

    #[test]
    fn a_page_that_names_only_its_site_is_not_a_song() {
        // A tab with notifications waiting reports this instead of a song's name,
        // and no artist at all.
        assert!(site_title("(451) YouTube"));
        assert!(site_title("(9)  youtube "));
        assert!(site_title("YouTube Music"));
        assert!(site_title("Shorts"));
        // A real title is not a site, badge or no badge.
        assert!(!site_title("Wuthering Waves EP3.8 — Lily"));
        assert!(!site_title("(451) Wuthering Impact"));
        // And the site's own name is never offered as a name to ask about.
        assert_eq!(title_runs("(451) YouTube"), Vec::<String>::new());
    }

    #[test]
    fn a_korean_song_gets_its_korean_words_not_a_translation() {
        // LRCLIB's "Love Options" by BESTie: an English translation under the
        // English title, the Korean words under "연애의 조건 (Love Options)".
        let record = |track: &str, artist: &str, words: &str| serde_json::json!({
            "trackName": track, "artistName": artist, "duration": 194.0,
            "syncedLyrics": format!("[00:01.00]{words}"),
        });
        let records = [
            record("Love Options", "BESTie", "A hundred roses"),
            record("연애의 조건 (Love Options)", "BESTie", "장미백송이 다이아 목걸이나 반지"),
        ];
        let hint = Script::of("BESTie(베스티) Love Options");
        assert_eq!(hint, Some(Script::Hangul));
        let best = best_record(&records, 194.0, "BESTie(베스티)", "Love Options", hint, true).unwrap().0;
        assert!(best.synced.unwrap().contains("장미"));
        // No hint (a Latin name): the English title's record, as before.
        let best = best_record(&records, 194.0, "BESTie", "Love Options", None, true).unwrap().0;
        assert!(best.synced.unwrap().contains("roses"));
        // An alias names the song; a remix's bracket does not.
        assert!(names_song("연애의 조건 (Love Options)", "Love Options"));
        assert!(!names_song("Get Lucky (Remix)", "Get Lucky"));
        assert!(artist_matches("BESTie", "BESTie(베스티)"));
        assert_eq!(Script::of("ゴーストルール"), Some(Script::Kana));
        assert!(Script::Kana.in_text("言を嘘"));
    }

    #[test]
    fn two_names_are_the_same_song_ignoring_case_and_punctuation() {
        assert!(same("Get Lucky", "get lucky"));
        assert!(same("Don't Stop Me Now", "Dont Stop Me Now"));
        assert!(same("  Song  ", "song"));
        // A different version is a different name, and so a weaker match.
        assert!(!same("Get Lucky", "Get Lucky (Remix)"));
        assert!(!same("Song", "Another Song"));
    }

    #[test]
    fn an_alias_in_another_script_is_the_same_song() {
        // How NetEase files a game song: the name in Latin, the alias in Han.
        assert!(names_song("Unwritten in the Stars（若能触及群星）", "Unwritten in the Stars"));
        // And how a Korean record carries its English name.
        assert!(names_song("연애의 조건 (Love Options)", "연애의 조건"));
        // A version tag in the same script is still a different name.
        assert!(!names_song("Get Lucky (Remix)", "Get Lucky"));
        assert!(!names_song("予以明日的花束（Instrumental）", "予以明日的花束"));
    }

    #[test]
    fn a_mixed_title_hides_its_name_in_runs() {
        // The radio EP's wrapper falls away: the Latin name is what is left,
        // and the longest CJK run is the song's other name.
        assert_eq!(
            title_runs("『鳴潮』先取ラジオEP3.0──モーニエ「Unwritten in the Stars(星々に触れられるなら)」"),
            ["Unwritten in the Stars", "星々に触れられるなら"]
        );
        // The CN theme song carries both names, one per script.
        assert_eq!(
            title_runs("《鳴潮》3.8莉莉主題曲《予以明日的花束 A Bouquet for Tomorrow》4K60帧"),
            ["A Bouquet for Tomorrow", "予以明日的花束"]
        );
        // A Latin title's own name, cut at the dash: the query loses the video's
        // tag, not the song. One run per script — the longest — is asked.
        assert_eq!(
            title_runs("A Future Woven from Bouquets - Official English Lyrics [wuwa song full Lily]"),
            ["A Future Woven from Bouquets"]
        );
        // The name in quotes is the song's own, and it beats the longer bare
        // run: a channel's name would otherwise be asked for instead.
        assert_eq!(
            title_runs("Wuthering Waves EP3.1 - Aemeath - \"Paper Plane\""),
            ["Paper Plane", "Wuthering Waves EP"]
        );
    }

    #[test]
    fn a_credit_line_is_a_list_of_people_and_a_duo_is_one_of_them() {
        // The first name is what the lists are compared on.
        assert_eq!(split_artists("Calvin Harris, Dua Lipa"), ["Calvin Harris", "Dua Lipa"]);
        assert_eq!(split_artists("A feat. B"), ["A", "B"]);
        assert_eq!(split_artists("A ft. B"), ["A", "B"]);
        assert_eq!(split_artists("A featuring B"), ["A", "B"]);
        assert_eq!(split_artists("A, B feat. C"), ["A", "B", "C"]);
        // A duo is one artist: cutting at "&" would file half their catalogue
        // under a solo act that does not exist.
        assert_eq!(split_artists("Simon & Garfunkel"), ["Simon & Garfunkel"]);
        assert_eq!(split_artists("Florence + the Machine"), ["Florence + the Machine"]);
        assert_eq!(split_artists("Charli xcx"), ["Charli xcx"]);
        // Bodies and whitespace do not make empty names.
        assert_eq!(split_artists("  "), Vec::<String>::new());
        assert_eq!(split_artists("A,,B"), ["A", "B"]);
    }

    #[test]
    fn a_duet_earns_the_exact_match_even_when_the_player_names_one_singer() {
        // The player says "Calvin Harris", the record says both: same song.
        assert!(artist_matches("Calvin Harris, Dua Lipa", "Calvin Harris"));
        assert!(artist_matches("Calvin Harris", "Calvin Harris, Dua Lipa"));
        // The same singer with a guest is still the same singer.
        assert!(artist_matches("A feat. B", "A"));
        // A different first artist is a cover, and gets no bonus.
        assert!(!artist_matches("Some Cover Band", "Calvin Harris"));
        assert!(!artist_matches("Calvin Harris, Dua Lipa", "Dua Lipa"));
        // An empty artist on our side credits nobody: a browser reporting a
        // page's document title names no one, and crediting every record for it
        // is how a search's first hit becomes "this song". Only the length can
        // speak there, which `best_record` asks for.
        assert!(!artist_matches("Anyone", ""));
        assert!(!artist_matches("Anyone", "   "));
    }

    #[test]
    fn a_colour_reaches_the_page_only_as_six_hex_digits() {
        assert!(is_hex_color("#ffffff"));
        assert!(is_hex_color("#1DB954"));
        assert!(is_hex_color("#000000"));
        for bad in [
            "ffffff", "#fff", "#fffffff", "#gggggg", "", "red", "rgb(1,2,3)", "#fff; background:url(x)",
        ] {
            assert!(!is_hex_color(bad), "accepted {bad:?}");
        }
    }

    #[test]
    fn only_https_to_a_public_host_is_asked() {
        assert!(allowed(&Url::parse("https://lrclib.net/api/get").unwrap()));
        for bad in [
            "http://lrclib.net/api/get",
            "ftp://lrclib.net/api/get",
            "https://localhost/api/get",
            "https://127.0.0.1/api/get",
            "https://[::1]/api/get",
            "https://0.0.0.0/api/get",
            "https://192.168.1.10/api/get",
            "https://10.1.2.3/api/get",
            "https://169.254.1.1/api/get",
            "https://[fd00::1]/api/get",
            "https://[fe80::1]/api/get",
            "https://100.64.0.1/api/get",
            "https://example.com@127.0.0.1/api/get",
        ] {
            assert!(!allowed(&Url::parse(bad).unwrap()), "{bad} must be refused");
        }
    }

    #[test]
    fn reserved_ranges_are_not_public() {
        for ip in ["127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.0.1", "169.254.0.1", "0.0.0.0", "100.64.0.1", "198.18.0.1", "240.0.0.1", "224.0.0.1"] {
            let ip: std::net::IpAddr = ip.parse().unwrap();
            assert!(!is_public(ip), "{ip} must not be public");
        }
        for ip in ["1.1.1.1", "20.190.151.6", "2606:4700:4700::1111"] {
            let ip: std::net::IpAddr = ip.parse().unwrap();
            assert!(is_public(ip), "{ip} must be public");
        }
    }

    #[test]
    fn a_record_gives_its_synced_and_plain_words() {
        let both = serde_json::json!({ "syncedLyrics": "[00:01.00]hi", "plainLyrics": "hi" });
        let l = from_record(&both, true);
        assert_eq!(l.synced.as_deref(), Some("[00:01.00]hi"));
        assert_eq!(l.plain.as_deref(), Some("hi"));
        assert!(l.exact);
        assert!(!l.is_empty());

        let blank = serde_json::json!({ "syncedLyrics": "  ", "plainLyrics": null });
        assert!(from_record(&blank, false).is_empty());
        assert!(!from_record(&blank, false).exact);
    }
}
