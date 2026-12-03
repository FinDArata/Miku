// Memory: Miku's local index of what she has already read — the Notetaker's
// notes, the calendar, notices, mail, Gmail's headers and the agents' turns.
// One SQLite file (memory.db) next to the other data, SQLite FTS5 on top, no
// network in this module and no telemetry.
//
// The index is a cache, never the source: losing it loses nothing. If the file
// cannot be opened, Memory is simply off (the island still runs), and every
// command says so instead of panicking.
//
// Ownership:
// - Rust reads notes (note.json), Outlook's list and Gmail's headers.
// - The island pushes calendar / gcal / notices (memory_replace_source) and
//   one document per finished agent turn (memory_put).
// Ask runs one chat turn from these documents, in a chat of its own: the
// conversation on screen is never touched.

pub mod search;
pub mod sources;
pub mod store;

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::Duration;

use serde::Serialize;
use serde_json::json;
use tauri::{AppHandle, Emitter, Manager, State};

use store::{doc_id, is_source, MemoryDoc, MemoryHit, MemoryStats, Store};

/// How many documents Ask sends to the provider.
const ASK_HITS: usize = 8;
/// How much of one source the prompt carries, in characters.
const ASK_SOURCE_CHARS: usize = 1200;

/// The store the whole app shares. `OnceLock` lets a module that has no
/// AppHandle (Gmail's watch, the mail poll) index what it just read, while
/// Tauri commands keep taking the same Arc through their State.
static GLOBAL: OnceLock<Arc<Memory>> = OnceLock::new();

pub fn init() -> Arc<Memory> {
    GLOBAL.get_or_init(|| Arc::new(Memory::new())).clone()
}

fn global() -> Option<&'static Arc<Memory>> {
    GLOBAL.get()
}

/// Gmail's newest headers, indexed right after a look that already fetched
/// them: no second connection, and never a body. A source the user switched
/// off is not indexed, and a Clear keeps its old envelopes out.
pub fn index_gmail_headers(mails: &[crate::gmail::GmailMail]) {
    let Some(memory) = global() else { return };
    if !memory.enabled_for("gmail") {
        return;
    }
    let now = crate::flow::store::now_ms() as i64;
    let _ = memory.with(|store| {
        store.index_gmail(mails, now)?;
        store.maybe_retention(now)
    });
}

/// The messages the Mail pill just listed.
pub fn index_mail_messages(messages: &[crate::mail::outlook::Message]) {
    let Some(memory) = global() else { return };
    if !memory.enabled_for("mail") {
        return;
    }
    let now = crate::flow::store::now_ms() as i64;
    let _ = memory.with(|store| {
        store.index_mail(messages, now)?;
        store.maybe_retention(now)
    });
}

/// A message whose body Miku just read (sorting, the chat's Mail switch, or
/// the message opened): its preview joins the index. The body stays in Outlook.
pub fn index_mail_text(message: &crate::mail::outlook::Message, text: &str) {
    let Some(memory) = global() else { return };
    if !memory.enabled_for("mail") {
        return;
    }
    let now = crate::flow::store::now_ms() as i64;
    let _ = memory.with(|store| {
        store.index_mail_text(message, text, now)?;
        store.maybe_retention(now)
    });
}

/// A note the Notetaker saved (one that is done recording), renamed or
/// summarized: its document follows without waiting for a restart.
pub fn refresh_note(id: String) {
    let Some(memory) = global() else { return };
    std::thread::spawn(move || {
        let now = crate::flow::store::now_ms() as i64;
        let folder = crate::notes::folder();
        let _ = memory.with(|store| sources::index_note_at(store, &folder, &id, now));
    });
}

/// A note the user deleted: its documents go with it.
pub fn forget_note(id: String) {
    let Some(memory) = global() else { return };
    std::thread::spawn(move || {
        let _ = memory.with(|store| store.remove("notes", &id));
    });
}

/// The one open connection, and the last reason it could not be opened.
pub struct Memory {
    db: Mutex<Option<Store>>,
    last_error: Mutex<Option<String>>,
    /// The user's switches, kept here so Gmail's watch and the Mail poll (no
    /// AppHandle between them) can tell a source is off before indexing it.
    sources: Mutex<BTreeMap<String, bool>>,
}

impl Memory {
    pub fn new() -> Memory {
        Memory {
            db: Mutex::new(None),
            last_error: Mutex::new(None),
            sources: Mutex::new(BTreeMap::new()),
        }
    }

    pub fn set_sources(&self, sources: &BTreeMap<String, bool>) {
        *self.sources.lock().unwrap_or_else(PoisonError::into_inner) = sources.clone();
    }

    /// Notes are always on; every other source follows Settings.
    pub fn enabled_for(&self, source: &str) -> bool {
        if source == "notes" {
            return true;
        }
        self.sources
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(source)
            .copied()
            .unwrap_or(true)
    }

    fn allowed_sources(&self) -> Vec<String> {
        store::SOURCES
            .iter()
            .filter(|source| self.enabled_for(source))
            .map(|source| source.to_string())
            .collect()
    }

    fn path() -> std::path::PathBuf {
        crate::settings::local_dir().join("memory.db")
    }

    /// Runs `f` on the open store, opening it on first use. The lock is never
    /// held across an await: every caller here is synchronous, on the blocking
    /// pool.
    fn with<T>(&self, f: impl FnOnce(&mut Store) -> rusqlite::Result<T>) -> Result<T, String> {
        let mut slot = self.db.lock().unwrap_or_else(PoisonError::into_inner);
        if slot.is_none() {
            match Store::open(&Self::path()) {
                Ok(store) => {
                    *slot = Some(store);
                    *self.last_error.lock().unwrap_or_else(PoisonError::into_inner) = None;
                }
                Err(err) => {
                    let text = format!("memory: cannot open {}: {err}", Self::path().display());
                    let mut last = self.last_error.lock().unwrap_or_else(PoisonError::into_inner);
                    // Logged once per distinct failure, not on every keystroke.
                    if last.as_deref() != Some(text.as_str()) {
                        crate::log::line(&text);
                        *last = Some(text.clone());
                    }
                    return Err(text);
                }
            }
        }
        let store = slot.as_mut().expect("opened above");
        let result = f(store);
        if let Err(err) = &result {
            crate::log::line(format!("memory: {err}"));
        }
        result.map_err(|e| e.to_string())
    }

    fn search(&self, query: &str, source: Option<&str>, limit: usize, now: i64) -> Result<Vec<MemoryHit>, String> {
        let Some(expr) = search::match_expr(query) else {
            return Ok(Vec::new());
        };
        // A source switched off is not searched, even though its indexed
        // documents stay on disk for the day it is switched on again.
        if source.is_some_and(|s| !self.enabled_for(s)) {
            return Ok(Vec::new());
        }
        let allowed = self.allowed_sources();
        self.with(|store| {
            store.maybe_retention(now)?;
            store.search(&expr, source, &allowed, limit, now)
        })
    }

    fn stats(&self) -> Result<MemoryStats, String> {
        let now = crate::flow::store::now_ms() as i64;
        self.with(|store| {
            store.maybe_retention(now)?;
            store.stats()
        })
    }

    fn replace_source(&self, source: &str, docs: &[MemoryDoc], now: i64) -> Result<(), String> {
        self.with(|store| {
            store.replace_source(source, docs, now)?;
            store.maybe_retention(now)
        })
    }

    fn put(&self, doc: &MemoryDoc, now: i64) -> Result<(), String> {
        self.with(|store| {
            store.put(doc, &doc_id(&doc.source, &doc.source_id, 0), now)?;
            store.mark_indexed(now)?;
            store.maybe_retention(now)
        })
    }

    fn remove(&self, source: &str, source_id: &str) -> Result<(), String> {
        self.with(|store| store.remove(source, source_id))
    }

    fn clear(&self, source: Option<&str>) -> Result<(), String> {
        let now = crate::flow::store::now_ms() as i64;
        self.with(|store| store.clear_user(source, now))
    }

    /// The startup pass: notes, mail and Gmail as they are now, respecting the
    /// switches and the Clear barriers. A restart never undoes a Clear.
    fn refresh(&self, now: i64) -> Result<MemoryStats, String> {
        self.with(|store| {
            store.maybe_retention(now)?;
            sources::index_notes(store, now)?;
            if self.enabled_for("mail") {
                store.index_mail(&crate::mail::memory_messages(), now)?;
            }
            if self.enabled_for("gmail") {
                store.index_gmail(&crate::gmail::memory_headers(), now)?;
            }
            store.maybe_retention(now)?;
            store.stats()
        })
    }

    /// What Settings' Rebuild asks for: the Clear barriers go, then everything
    /// still readable is indexed again. Switched-off sources stay untouched.
    fn rebuild(&self, now: i64) -> Result<MemoryStats, String> {
        self.with(|store| {
            store.clear_barriers()?;
            store.maybe_retention(now)?;
            sources::index_notes(store, now)?;
            if self.enabled_for("mail") {
                store.index_mail(&crate::mail::memory_messages(), now)?;
            }
            if self.enabled_for("gmail") {
                store.index_gmail(&crate::gmail::memory_headers(), now)?;
            }
            store.maybe_retention(now)?;
            store.stats()
        })
    }
}

/// Settings → Memory: a source the user has not switched off is indexed.
/// Notes have no switch: they are the memory's reason to exist.
pub fn source_enabled(settings: &crate::settings::Settings, source: &str) -> bool {
    if source == "notes" {
        return true;
    }
    settings.memory_sources.get(source).copied().unwrap_or(true)
}

/// A command's `source` argument: absent means "all", a known id is itself,
/// and a typo is an error — never a silent "all".
pub(crate) fn parse_source_arg(source: Option<String>) -> Result<Option<String>, String> {
    match source {
        None => Ok(None),
        Some(value) if is_source(&value) => Ok(Some(value)),
        Some(value) => Err(format!("memory: unknown source {value}")),
    }
}

/// Indexes what Rust owns at launch, a few seconds after the island is up so
/// boot is never waiting on SQLite. The Clear barriers stay: a restart does not
/// undo a Clear.
pub fn start(app: AppHandle) {
    let memory = init();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(3));
        let settings = {
            let shared = app.state::<crate::Shared>();
            let clone = shared.settings.lock().unwrap_or_else(PoisonError::into_inner).clone();
            clone
        };
        memory.set_sources(&settings.memory_sources);
        let now = crate::flow::store::now_ms() as i64;
        match memory.refresh(now) {
            Ok(stats) => crate::log::line(format!("memory: {} documents indexed", stats.total)),
            Err(err) => crate::log::line(format!("memory: not indexed: {err}")),
        }
        let _ = app.emit("memory-reindex", ());
    });
}

// ── Commands ──────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn memory_search(
    memory: State<'_, Arc<Memory>>,
    shared: State<'_, crate::Shared>,
    query: String,
    source: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<MemoryHit>, String> {
    let memory = memory.inner().clone();
    let source = parse_source_arg(source)?;
    let limit = limit.unwrap_or(20).clamp(1, 50);
    let now = crate::flow::store::now_ms() as i64;
    {
        let settings = shared.settings.lock().unwrap_or_else(PoisonError::into_inner);
        memory.set_sources(&settings.memory_sources);
    }
    tauri::async_runtime::spawn_blocking(move || memory.search(&query, source.as_deref(), limit, now))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn memory_stats(memory: State<'_, Arc<Memory>>) -> Result<MemoryStats, String> {
    let memory = memory.inner().clone();
    tauri::async_runtime::spawn_blocking(move || memory.stats())
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn memory_clear(app: AppHandle, memory: State<'_, Arc<Memory>>, source: Option<String>) -> Result<(), String> {
    let memory = memory.inner().clone();
    // None means every source; a typo must not mean the same thing.
    let source = parse_source_arg(source)?;
    let target = source.clone();
    let done = tauri::async_runtime::spawn_blocking(move || memory.clear(target.as_deref()))
        .await
        .map_err(|e| e.to_string())?;
    let _ = app.emit("memory-changed", json!({ "source": source }));
    done
}

/// Scans notes, mail and Gmail again, then asks the island to send its own
/// sources back. A rebuild is the one thing that lifts a Clear's barrier:
/// what is still readable comes back.
#[tauri::command]
pub async fn memory_rebuild(app: AppHandle, memory: State<'_, Arc<Memory>>, shared: State<'_, crate::Shared>) -> Result<MemoryStats, String> {
    let memory = memory.inner().clone();
    {
        let settings = shared.settings.lock().unwrap_or_else(PoisonError::into_inner);
        memory.set_sources(&settings.memory_sources);
    }
    let now = crate::flow::store::now_ms() as i64;
    let stats = tauri::async_runtime::spawn_blocking(move || memory.rebuild(now))
        .await
        .map_err(|e| e.to_string())?;
    let _ = app.emit("memory-reindex", ());
    stats
}

/// The startup pass on demand: index what Rust already has (notes, the Mail
/// list, Gmail's headers), respecting the switches and the Clear barriers.
/// Unlike Rebuild, this lifts nothing: flipping a source back on must not undo
/// a Clear the user asked for.
#[tauri::command]
pub async fn memory_refresh(
    app: AppHandle,
    memory: State<'_, Arc<Memory>>,
    shared: State<'_, crate::Shared>,
) -> Result<MemoryStats, String> {
    let memory = memory.inner().clone();
    {
        let settings = shared.settings.lock().unwrap_or_else(PoisonError::into_inner);
        memory.set_sources(&settings.memory_sources);
    }
    let now = crate::flow::store::now_ms() as i64;
    let stats = tauri::async_runtime::spawn_blocking(move || memory.refresh(now))
        .await
        .map_err(|e| e.to_string())?;
    let _ = app.emit("memory-changed", json!({ "source": null }));
    stats
}

/// The island's own sources (calendar, Google events, notices) replace the
/// whole source at once. A source switched off in Settings is emptied instead.
#[tauri::command]
pub async fn memory_replace_source(
    app: AppHandle,
    memory: State<'_, Arc<Memory>>,
    shared: State<'_, crate::Shared>,
    source: String,
    docs: Vec<MemoryDoc>,
) -> Result<(), String> {
    if !matches!(source.as_str(), "calendar" | "gcal" | "notices") {
        return Err(format!("memory: {source} is not the island's to replace"));
    }
    let enabled = {
        let settings = shared.settings.lock().unwrap_or_else(PoisonError::into_inner).clone();
        memory.set_sources(&settings.memory_sources);
        source_enabled(&settings, &source)
    };
    let memory = memory.inner().clone();
    let now = crate::flow::store::now_ms() as i64;
    let src = source.clone();
    let done = tauri::async_runtime::spawn_blocking(move || {
        if !enabled {
            // Switched off means not indexed, not deleted: the documents stay
            // for the day it is switched back on.
            return Ok(());
        }
        // A page that sends a broken source stops at the command; nothing
        // half-written reaches the index.
        let clean: Vec<MemoryDoc> = docs
            .into_iter()
            .filter(|d| d.source == src && !d.source_id.trim().is_empty())
            .take(5000)
            .collect();
        memory.replace_source(&src, &clean, now)
    })
    .await
    .map_err(|e| e.to_string())?;
    let _ = app.emit("memory-changed", json!({ "source": source }));
    done
}

/// One agent turn (the island sends it at Stop). Arbitrary documents are not
/// accepted: only an agent's own, which the island alone produces.
#[tauri::command]
pub async fn memory_put(
    memory: State<'_, Arc<Memory>>,
    shared: State<'_, crate::Shared>,
    doc: MemoryDoc,
) -> Result<(), String> {
    if doc.source != "agent" || doc.source_id.trim().is_empty() {
        return Err("memory: only an agent turn can be put".into());
    }
    let enabled = {
        let settings = shared.settings.lock().unwrap_or_else(PoisonError::into_inner).clone();
        memory.set_sources(&settings.memory_sources);
        source_enabled(&settings, "agent")
    };
    if !enabled {
        return Ok(());
    }
    let memory = memory.inner().clone();
    let now = crate::flow::store::now_ms() as i64;
    tauri::async_runtime::spawn_blocking(move || memory.put(&doc, now))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn memory_remove(app: AppHandle, memory: State<'_, Arc<Memory>>, source: String, source_id: String) -> Result<(), String> {
    if !is_source(&source) || source_id.trim().is_empty() {
        return Err("memory: bad document".into());
    }
    let memory = memory.inner().clone();
    let src = source.clone();
    let done = tauri::async_runtime::spawn_blocking(move || memory.remove(&src, &source_id))
        .await
        .map_err(|e| e.to_string())?;
    let _ = app.emit("memory-changed", json!({ "source": source }));
    done
}

/// The answer to Ask: the text (when a provider answered), the hits it was
/// built from, and why it could not answer. "empty" and "noProvider" are not
/// errors: the page still shows the search results under its line.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryAnswer {
    /// "ok" | "empty" | "noProvider" | "error"
    pub status: String,
    pub text: Option<String>,
    pub error: Option<String>,
    pub hits: Vec<MemoryHit>,
}

/// One-shot: a chat of its own, no history, nothing written to the chat view.
#[tauri::command]
pub async fn memory_ask(
    memory: State<'_, Arc<Memory>>,
    shared: State<'_, crate::Shared>,
    question: String,
) -> Result<MemoryAnswer, String> {
    let question = question.trim().to_string();
    if question.is_empty() {
        return Ok(MemoryAnswer { status: "empty".into(), text: None, error: None, hits: Vec::new() });
    }
    let settings = shared.settings.lock().unwrap_or_else(PoisonError::into_inner).clone();
    memory.set_sources(&settings.memory_sources);
    let memory = memory.inner().clone();
    let now = crate::flow::store::now_ms() as i64;
    let asked = question.clone();
    let (hits, bodies) = tauri::async_runtime::spawn_blocking(move || {
        let hits = memory.search(&asked, None, ASK_HITS, now)?;
        let mut bodies = Vec::with_capacity(hits.len());
        for hit in &hits {
            bodies.push(memory.with(|store| store.body_of(&hit.id))?.unwrap_or_else(|| hit.snippet.clone()));
        }
        Ok::<_, String>((hits, bodies))
    })
    .await
    .map_err(|e| e.to_string())??;

    if hits.is_empty() {
        return Ok(MemoryAnswer {
            status: "empty".into(),
            text: Some(crate::i18n::t("I couldn't find that in your memory.").to_string()),
            error: None,
            hits,
        });
    }

    if !provider_ready(&settings) {
        return Ok(MemoryAnswer { status: "noProvider".into(), text: None, error: None, hits });
    }
    let sources: Vec<search::AskSource> = hits
        .iter()
        .zip(bodies.iter())
        .map(|(hit, body)| search::AskSource {
            label: search::label(&hit.source),
            title: hit.title.clone(),
            at: hit.at,
            text: search::shorten(body, ASK_SOURCE_CHARS),
        })
        .collect();
    let prompt = search::ask_prompt(&question, &sources);
    // One shot, no tools, no web: this is the one path that never goes through
    // the chat's history or its streamed deltas.
    match crate::chat::memory_once(&settings, search::ask_system(), &prompt).await {
        Ok(text) => Ok(MemoryAnswer { status: "ok".into(), text: Some(text), error: None, hits }),
        Err(err) => Ok(MemoryAnswer { status: "error".into(), text: None, error: Some(err), hits }),
    }
}

/// Whether the chat provider can answer at all: its key, its own terminal
/// tool (installed, not merely switched on), a local server with an address —
/// or the user's Claude Code for Anthropic.
fn provider_ready(settings: &crate::settings::Settings) -> bool {
    provider_ready_with(
        settings,
        |provider| crate::cli_relay::installed(provider).is_some(),
        crate::claude::ready,
        crate::secrets::present,
        |settings, provider| crate::local_chat::server(settings, provider).map(|server| server.url),
    )
}

/// The same decision with its probes handed in, so the tests can describe a
/// machine without touching the real keychain or PATH.
fn provider_ready_with(
    settings: &crate::settings::Settings,
    installed: impl Fn(&str) -> bool,
    claude_ready: impl Fn() -> bool,
    secret: impl Fn(&str) -> bool,
    local_url: impl Fn(&crate::settings::Settings, &str) -> Option<String>,
) -> bool {
    let provider = settings.chat_provider.as_str();
    if crate::cli_relay::uses_subscription(settings, provider) {
        // Switched on is not installed: the chat's own send says so too.
        return installed(provider);
    }
    if provider.is_empty() || provider == crate::chat::ANTHROPIC {
        return claude_ready();
    }
    if let Some(def) = crate::openai_compat::provider(provider) {
        return secret(def.key);
    }
    local_url(settings, provider).is_some_and(|url| !url.trim().is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::Settings;

    #[test]
    fn notes_are_always_indexed_and_the_other_switches_are_opt_out() {
        let mut settings = Settings::default();
        assert!(source_enabled(&settings, "notes"));
        assert!(source_enabled(&settings, "mail"));
        settings.memory_sources.insert("mail".into(), false);
        assert!(!source_enabled(&settings, "mail"));
        // An unknown source is indexed unless Settings says otherwise.
        assert!(source_enabled(&settings, "gcal"));
    }

    #[test]
    fn only_the_sources_miku_knows_are_accepted() {
        assert!(is_source("calendar") && is_source("agent"));
        assert!(!is_source("email") && !is_source("notes#1"));
    }

    #[test]
    fn a_switch_off_stops_the_indexers_and_notes_never_switch_off() {
        let memory = Memory::new();
        assert!(memory.enabled_for("mail") && memory.enabled_for("notes"));
        memory.set_sources(&BTreeMap::from([("mail".to_string(), false)]));
        assert!(!memory.enabled_for("mail"));
        assert!(!memory.allowed_sources().contains(&"mail".to_string()));
        assert!(memory.enabled_for("notes"), "notes have no switch");
        assert!(memory.allowed_sources().contains(&"notes".to_string()));
        memory.set_sources(&BTreeMap::new());
        assert!(memory.enabled_for("mail"), "missing means on");
    }

    #[test]
    fn a_typo_in_clear_is_an_error_not_clear_all() {
        assert_eq!(parse_source_arg(None).unwrap(), None);
        assert_eq!(parse_source_arg(Some("mail".into())).unwrap().as_deref(), Some("mail"));
        assert!(parse_source_arg(Some("mial".into())).is_err());
        assert!(parse_source_arg(Some("".into())).is_err());
    }

    #[test]
    fn ask_needs_a_provider_that_really_answers() {
        let mut settings = Settings::default(); // Anthropic, no key or CLI here.
        assert!(!provider_ready_with(&settings, |_| false, || false, |_| false, |_, _| None));

        // Switched on but not installed is not a provider.
        settings.chat_provider = "google".into();
        settings.chat_subscriptions.insert("google".into(), true);
        assert!(!provider_ready_with(&settings, |_| false, || true, |_| true, |_, _| None));
        assert!(provider_ready_with(&settings, |_| true, || false, |_| false, |_, _| None));

        // A local server with no address yet is not one either.
        settings.chat_provider = "ollama".into();
        assert!(!provider_ready_with(&settings, |_| false, || false, |_| false, |_, _| None));
        assert!(provider_ready_with(&settings, |_| false, || false, |_| false, |_, _| {
            Some("http://127.0.0.1:11434".into())
        }));
        // A cloud key is the provider (the subscription is off for this one).
        settings.chat_provider = "openai".into();
        settings.chat_subscriptions.insert("openai".into(), false);
        assert!(!provider_ready_with(&settings, |_| false, || false, |_| false, |_, _| None));
        assert!(provider_ready_with(&settings, |_| false, || false, |_| true, |_, _| None));
    }
}
