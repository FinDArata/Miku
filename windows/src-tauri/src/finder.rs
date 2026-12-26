// "Change lyrics": its own window (lyrics-find.html), the search behind it and
// the album covers it shows. The page cannot reach the network (CSP), so both
// come through here. Apple is only asked while this window is open, and only
// while Settings → Album covers is on.

use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use reqwest::Url;
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::i18n::t;
use crate::lyrics::{artist_matches, get_json, same, search, Answer};

pub const WINDOW_LABEL: &str = "finder";

/// Longer than any song's name with its artist.
const MAX_QUERY: usize = 200;
const MAX_RECORDS: usize = 30;

/// Whether the window is up: a queued cover request checks it before leaving.
static OPEN: AtomicBool = AtomicBool::new(false);

// ── The window ────────────────────────────────────────────────────────────────

fn page_url(app: &AppHandle) -> WebviewUrl {
    #[cfg(dev)]
    if let Some(mut base) = app.config().build.dev_url.clone() {
        base.set_path("/lyrics-find.html");
        return WebviewUrl::External(base);
    }
    let _ = app;
    WebviewUrl::App("lyrics-find.html".into())
}

/// Created hidden at launch and only shown and hidden afterwards: a WebView2
/// window built later comes up blank in this app (create_settings_window).
pub fn setup(app: &AppHandle) {
    let built = WebviewWindowBuilder::new(app, WINDOW_LABEL, page_url(app))
        .additional_browser_args(crate::BROWSER_ARGS)
        .title(t("Change lyrics"))
        .inner_size(1040.0, 720.0)
        .min_inner_size(760.0, 560.0)
        .theme(Some(tauri::Theme::Dark))
        .visible(false)
        .center()
        .build();
    match built {
        Ok(win) => {
            let this = win.clone();
            win.on_window_event(move |event| {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    hide(&this);
                }
            });
        }
        Err(err) => crate::log::line(format!("finder window failed: {err}")),
    }
}

/// Closing without "Use" gives the song its own words back, on every surface.
fn hide(win: &WebviewWindow) {
    OPEN.store(false, Ordering::Relaxed);
    crate::platform::hide_window(win);
    let _ = win.emit("lyrics-choice", serde_json::json!({ "type": "cancel" }));
    let _ = win.emit_to(WINDOW_LABEL, "finder-shown", false);
}

/// Opens the window, or focuses it when it is already up.
pub fn open(app: &AppHandle) {
    let Some(win) = app.get_webview_window(WINDOW_LABEL) else {
        return;
    };
    let was_open = OPEN.swap(true, Ordering::Relaxed);
    let _ = win.set_title(&t("Change lyrics"));
    let _ = win.unminimize();
    crate::platform::show_window(&win);
    crate::platform::bring_to_foreground(&win);
    if !was_open {
        let _ = win.emit_to(WINDOW_LABEL, "finder-shown", true);
    }
}

#[tauri::command]
pub fn finder_open(app: AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || open(&handle));
}

#[tauri::command]
pub fn finder_visible() -> bool {
    OPEN.load(Ordering::Relaxed)
}

#[tauri::command]
pub fn finder_close(app: AppHandle) {
    if let Some(win) = app.get_webview_window(WINDOW_LABEL) {
        hide(&win);
    }
}

// ── The search ────────────────────────────────────────────────────────────────

/// One record with words, as the window lists it.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Found {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration: Option<f64>,
    pub synced: Option<String>,
    pub plain: Option<String>,
    /// NetEase's word-timed sheet.
    pub words: Option<String>,
}

/// An LRCLIB record with words to show; instrumentals and empty ones are not.
fn found(record: &Value) -> Option<Found> {
    if record.get("instrumental").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    let text = |key: &str| {
        record
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let (synced, plain) = (text("syncedLyrics"), text("plainLyrics"));
    if synced.is_none() && plain.is_none() {
        return None;
    }
    Some(Found {
        id: format!("lrclib:{}", record.get("id").and_then(Value::as_i64)?),
        title: text("trackName")?,
        artist: text("artistName").unwrap_or_default(),
        album: text("albumName").unwrap_or_default(),
        duration: record.get("duration").and_then(Value::as_f64),
        synced,
        plain,
        words: None,
    })
}

/// NetEase's one best record for the question: the length nearest the song's.
async fn netease_best(query: &str, duration: f64) -> Option<Found> {
    let mut url = Url::parse(&format!("{}/cloudsearch/pc", crate::lyrics::NETEASE)).ok()?;
    url.query_pairs_mut()
        .append_pair("s", query)
        .append_pair("type", "1")
        .append_pair("limit", "10");
    let Answer::Found(json) = get_json(url).await else {
        return None;
    };
    let length = |song: &Value| song.get("dt").and_then(Value::as_f64).map(|ms| ms / 1000.0);
    let gap = |song: &Value| match length(song) {
        Some(l) if duration > 0.0 => (l - duration).abs(),
        _ => f64::MAX,
    };
    // `min_by` keeps the first of equals: NetEase's own order without a length.
    let song = json
        .pointer("/result/songs")?
        .as_array()?
        .iter()
        .min_by(|a, b| gap(a).total_cmp(&gap(b)))?;
    let id = song.get("id").and_then(Value::as_i64)?;
    let mut url = Url::parse(&format!("{}/song/lyric", crate::lyrics::NETEASE)).ok()?;
    url.query_pairs_mut()
        .append_pair("id", &id.to_string())
        .append_pair("lv", "1")
        .append_pair("yv", "1");
    let Answer::Found(sheet) = get_json(url).await else {
        return None;
    };
    let field = |key: &str| {
        sheet
            .pointer(&format!("/{key}/lyric"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let (synced, words) = (field("lrc"), field("yrc"));
    if synced.is_none() && words.is_none() {
        return None;
    }
    let name = |v: Option<&Value>| v.and_then(Value::as_str).unwrap_or_default().to_string();
    Some(Found {
        id: format!("netease:{id}"),
        title: name(song.get("name")),
        artist: song
            .get("ar")
            .and_then(Value::as_array)
            .map(|list| {
                list.iter()
                    .filter_map(|a| a.get("name").and_then(Value::as_str))
                    .collect::<Vec<_>>()
                    .join(", ")
            })
            .unwrap_or_default(),
        album: name(song.pointer("/al/name")),
        duration: length(song),
        synced,
        plain: None,
        words,
    })
}

/// `Err` when the service could not answer at all (offline, busy).
#[tauri::command]
pub async fn lyrics_search(app: AppHandle, query: String, duration: f64) -> Result<Vec<Found>, ()> {
    let query: String = query.trim().chars().take(MAX_QUERY).collect();
    if query.is_empty() {
        return Ok(Vec::new());
    }
    let netease = app
        .try_state::<crate::Shared>()
        .is_some_and(|s| s.settings.lock().unwrap().lyrics_netease);
    let best = if netease {
        netease_best(&query, duration).await
    } else {
        None
    };
    let records = search(&query).await;
    if records.is_none() && best.is_none() {
        return Err(());
    }
    Ok(best
        .into_iter()
        .chain(records.unwrap_or_default().iter().filter_map(found))
        .take(MAX_RECORDS)
        .collect())
}

// ── Album covers (Apple) ──────────────────────────────────────────────────────

const ITUNES: &str = "https://itunes.apple.com/search";
const MAX_SEARCH: usize = 256 * 1024;
const MAX_IMAGE: usize = 512 * 1024;
const MAX_COVERS: usize = 100;
/// How long Apple is left alone after it says 403 or 429.
const BACK_OFF: Duration = Duration::from_secs(10 * 60);

/// https to apple.com or mzstatic.com and nowhere else, redirects included.
fn apple_url(url: &Url) -> bool {
    url.scheme() == "https"
        && url.port().is_none()
        && url.host_str().is_some_and(|host| {
            ["apple.com", "mzstatic.com"].iter().any(|domain| {
                host == *domain
                    || host
                        .strip_suffix(domain)
                        .is_some_and(|sub| sub.ends_with('.'))
            })
        })
}

/// `None` rather than a default client: that one would follow any redirect.
static APPLE: LazyLock<Option<reqwest::Client>> = LazyLock::new(|| {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() < 3 && apple_url(attempt.url()) {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
        .timeout(Duration::from_secs(8))
        .user_agent(concat!("Miku/", env!("CARGO_PKG_VERSION")))
        .build()
        .ok()
});

static BLOCKED: Mutex<Option<Instant>> = Mutex::new(None);
static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(3);
/// Answers by question, oldest first; `None` is "Apple has no such cover".
type Covers = Vec<(String, Option<String>)>;
static COVERS: Mutex<Covers> = Mutex::new(Vec::new());

fn blocked() -> bool {
    BLOCKED
        .lock()
        .unwrap()
        .is_some_and(|until| Instant::now() < until)
}

async fn apple_get(url: Url, cap: usize) -> Option<Vec<u8>> {
    if !apple_url(&url) {
        return None;
    }
    let _slot = SLOTS.acquire().await.ok()?;
    if blocked() || !OPEN.load(Ordering::Relaxed) {
        return None;
    }
    let response = APPLE.as_ref()?.get(url).send().await.ok()?;
    if matches!(response.status().as_u16(), 403 | 429) {
        *BLOCKED.lock().unwrap() = Some(Instant::now() + BACK_OFF);
        return None;
    }
    if !response.status().is_success() {
        return None;
    }
    crate::net::read_capped(response, cap).await.ok()
}

/// The artwork of the first result that is this artist's and this album (or,
/// with no album known, this song). A near miss is no cover at all.
fn art_url(json: &Value, artist: &str, album: &str, title: &str) -> Option<Url> {
    let bare = |name: &str| {
        name.trim_end_matches(" - Single")
            .trim_end_matches(" - EP")
            .to_string()
    };
    json.get("results")?.as_array()?.iter().find_map(|hit| {
        let text = |key: &str| hit.get(key).and_then(Value::as_str).unwrap_or_default();
        let named = if album.is_empty() {
            same(text("trackName"), title)
        } else {
            same(&bare(text("collectionName")), &bare(album))
        };
        if !named || !artist_matches(text("artistName"), artist) {
            return None;
        }
        let url = Url::parse(&text("artworkUrl100").replace("100x100", "200x200")).ok()?;
        apple_url(&url).then_some(url)
    })
}

/// The picture as a data URL, when the bytes are a JPEG or a PNG.
fn data_url(bytes: &[u8]) -> Option<String> {
    let kind = if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "jpeg"
    } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "png"
    } else {
        return None;
    };
    Some(format!(
        "data:image/{kind};base64,{}",
        crate::claude::base64_for(bytes)
    ))
}

async fn cover_with<G, F>(
    enabled: bool,
    artist: &str,
    album: &str,
    title: &str,
    get: G,
) -> Option<String>
where
    G: Fn(Url, usize) -> F,
    F: Future<Output = Option<Vec<u8>>>,
{
    let short = |s: &str| s.trim().chars().take(MAX_QUERY).collect::<String>();
    let (artist, album, title) = (short(artist), short(album), short(title));
    let what = if album.is_empty() { &title } else { &album };
    if !enabled || artist.is_empty() || what.is_empty() {
        return None;
    }
    let entity = if album.is_empty() { "song" } else { "album" };
    let key = format!("{entity}\0{artist}\0{what}").to_lowercase();
    if let Some((_, kept)) = COVERS.lock().unwrap().iter().find(|(k, _)| *k == key) {
        return kept.clone();
    }
    let mut url = Url::parse(ITUNES).ok()?;
    url.query_pairs_mut()
        .append_pair("term", &format!("{artist} {what}"))
        .append_pair("media", "music")
        .append_pair("entity", entity)
        .append_pair("limit", "10");
    // A failure is not remembered: the next look asks again.
    let json: Value = serde_json::from_slice(&get(url, MAX_SEARCH).await?).ok()?;
    let cover = match art_url(&json, &artist, &album, &title) {
        Some(url) => Some(data_url(&get(url, MAX_IMAGE).await?)?),
        None => None,
    };
    let mut covers = COVERS.lock().unwrap();
    if covers.len() >= MAX_COVERS {
        covers.remove(0);
    }
    covers.push((key, cover.clone()));
    cover
}

/// Only for the Change lyrics window, only while it is on screen.
#[tauri::command]
pub async fn lyrics_cover(
    window: WebviewWindow,
    artist: String,
    album: String,
    title: String,
) -> Option<String> {
    if window.label() != WINDOW_LABEL || !OPEN.load(Ordering::Relaxed) {
        return None;
    }
    let enabled = window
        .app_handle()
        .try_state::<crate::Shared>()
        .is_some_and(|s| s.settings.lock().unwrap().finder_covers);
    cover_with(enabled, &artist, &album, &title, apple_get).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[test]
    fn only_apple_over_https() {
        let ok = |u: &str| apple_url(&Url::parse(u).unwrap());
        assert!(ok("https://itunes.apple.com/search?term=x"));
        assert!(ok("https://is1-ssl.mzstatic.com/image/a.jpg"));
        for bad in [
            "http://itunes.apple.com/search",
            "https://itunes.apple.com.evil.test/x",
            "https://notapple.com/x",
            "https://evilmzstatic.com/x",
            "https://itunes.apple.com:8443/x",
            "https://127.0.0.1/x",
        ] {
            assert!(!ok(bad), "{bad}");
        }
    }

    #[test]
    fn a_cover_needs_this_artist_and_album() {
        let json = serde_json::json!({ "results": [
            { "artistName": "Other", "collectionName": "Blue", "artworkUrl100": "https://a.mzstatic.com/1/100x100bb.jpg" },
            { "artistName": "Demo", "collectionName": "Blue - Single", "artworkUrl100": "https://a.mzstatic.com/2/100x100bb.jpg" },
        ]});
        let url = art_url(&json, "Demo", "Blue", "Song").unwrap();
        assert_eq!(url.as_str(), "https://a.mzstatic.com/2/200x200bb.jpg");
        assert!(art_url(&json, "Demo", "Red", "Song").is_none());
        assert!(art_url(&json, "Nobody", "Blue", "Song").is_none());
        let elsewhere = serde_json::json!({ "results": [
            { "artistName": "Demo", "collectionName": "Blue", "artworkUrl100": "https://evil.test/100x100.jpg" },
        ]});
        assert!(art_url(&elsewhere, "Demo", "Blue", "Song").is_none());
    }

    #[test]
    fn only_pictures_become_data_urls() {
        assert!(data_url(&[0xFF, 0xD8, 0xFF, 0x00])
            .unwrap()
            .starts_with("data:image/jpeg;base64,"));
        assert!(data_url(b"<svg onload=alert(1)>").is_none());
    }

    #[tokio::test]
    async fn covers_off_asks_nothing_and_an_answer_is_asked_once() {
        let asked = AtomicUsize::new(0);
        let get = |url: Url, _: usize| {
            asked.fetch_add(1, Ordering::SeqCst);
            let body = if url.host_str() == Some("itunes.apple.com") {
                br#"{"results":[{"artistName":"Once","collectionName":"Only","artworkUrl100":"https://a.mzstatic.com/100x100.jpg"}]}"#.to_vec()
            } else {
                vec![0xFF, 0xD8, 0xFF, 0x00]
            };
            async move { Some(body) }
        };
        assert_eq!(cover_with(false, "Once", "Only", "Song", get).await, None);
        assert_eq!(asked.load(Ordering::SeqCst), 0);
        assert!(cover_with(true, "Once", "Only", "Song", get)
            .await
            .is_some());
        assert!(cover_with(true, "once", "only", "Song", get)
            .await
            .is_some());
        assert_eq!(asked.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn instrumentals_and_wordless_records_are_left_out() {
        let record = |extra: Value| {
            let mut base = serde_json::json!({ "id": 1, "trackName": "T", "artistName": "A", "duration": 60.0 });
            base.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            found(&base)
        };
        assert!(record(serde_json::json!({ "plainLyrics": "la" })).is_some());
        assert!(record(serde_json::json!({ "plainLyrics": "la", "instrumental": true })).is_none());
        assert!(record(serde_json::json!({ "plainLyrics": "  " })).is_none());
    }
}
