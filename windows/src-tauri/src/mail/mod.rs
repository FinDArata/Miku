// The Mail pill on Windows: classic Outlook, driven through its COM objects (outlook.rs).
// Port of MailController / MailTriageStore / MailAgent from the Mac, where Apple Mail plays
// Outlook's part.
//
// - The pill: the latest messages of every inbox, a search and quick filters, and actions
//   on a message (each one the user's click).
// - The Mail section of the Miku window: automatic sorting (off by default), rules, banned
//   words, VIPs, a journal with Undo, and what Miku sent.
// - The chat's Mail switch: the AI gets the latest messages and may answer with a plan
//   (plan.rs) that runs only after the user clicks Run on its card.
//
// Outlook is read every 60 s only while the pill is on or the sorting is, and only when
// OUTLOOK.EXE runs: Miku never starts Outlook, and a closed Outlook costs nothing.
// Miku never deletes a message.

pub mod outlook;
pub mod store;
pub mod triage;

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use outlook::{Message, RunError};
use store::{JournalEntry, Store};
use triage::{Action, Facts, Filter, Query, Reason, Settings};

pub const PILL: &str = "integration_mail";
const OUTLOOK_EXE: &str = "OUTLOOK.EXE";
const TIMEOUT: Duration = Duration::from_secs(40);
const KEEP: usize = 12;
const MAX_SHOWN: usize = 60;

static BUSY: AtomicBool = AtomicBool::new(false);
static COUNTER: AtomicU64 = AtomicU64::new(0);

struct BusyGuard<'a>(&'a AtomicBool);

impl<'a> Drop for BusyGuard<'a> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

struct Runtime {
    store: Store,
    shown: usize,
    /// The card's list and unread count, as last read.
    last: Vec<Message>,
    last_unread: i64,
}

fn rt() -> MutexGuard<'static, Runtime> {
    static RT: OnceLock<Mutex<Runtime>> = OnceLock::new();
    RT.get_or_init(|| {
        Mutex::new(Runtime {
            store: Store::load(crate::platform::config_dir().join("mail")),
            shown: KEEP,
            last: Vec::new(),
            last_unread: 0,
        })
    })
    .lock()
    .unwrap_or_else(|e| e.into_inner())
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn new_id() -> String {
    format!("{:x}-{:x}", now_ms(), COUNTER.fetch_add(1, Ordering::Relaxed))
}

fn sender_of(m: &Message) -> String {
    if m.sender_name.is_empty() { m.address.clone() } else { format!("{} <{}>", m.sender_name, m.address) }
}

fn pill_on(app: &AppHandle) -> bool {
    app.try_state::<crate::Shared>()
        .map(|shared| shared.settings.lock().unwrap().active_integrations.iter().any(|x| x == PILL))
        .unwrap_or(false)
}

/// A process snapshot is a full Toolhelp32 walk, and the pill asks every tick
/// only to know whether Outlook is running: two seconds of answer is enough.
const OUTLOOK_CACHE: Duration = Duration::from_secs(2);
static OUTLOOK_SEEN: Mutex<Option<(Instant, bool)>> = Mutex::new(None);

fn outlook_open() -> bool {
    if !cfg!(windows) {
        return false;
    }
    let now = Instant::now();
    if let Some((at, running)) = *OUTLOOK_SEEN.lock().unwrap() {
        if now.duration_since(at) < OUTLOOK_CACHE {
            return running;
        }
    }
    let running = crate::platform::process_running(OUTLOOK_EXE);
    *OUTLOOK_SEEN.lock().unwrap() = Some((now, running));
    running
}

fn emit_card(app: &AppHandle, running: bool) {
    let data = {
        let r = rt();
        json!({
            "running": running,
            "windows": cfg!(windows),
            "unread": r.last_unread,
            "messages": r.last,
            "shown": r.shown,
            "maxShown": MAX_SHOWN,
        })
    };
    let _ = app.emit_to(crate::island::WINDOW_LABEL, "integration", json!({
        "id": PILL, "data": data, "error": Value::Null, "event": Value::Null,
    }));
}

// ── Polling ──────────────────────────────────────────────────────────────────

pub fn start(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(8)).await;
        let mut ticker = tokio::time::interval(Duration::from_secs(60));
        loop {
            ticker.tick().await;
            poll(&app).await;
        }
    });
}

/// Reads the inboxes (the card, and the sorting) when the pill or the sorting is on.
pub async fn poll(app: &AppHandle) {
    if crate::integrations::PAUSED.load(Ordering::Relaxed) {
        return;
    }
    let pill = pill_on(app);
    let auto = rt().store.settings.auto_sort;
    if !pill && !auto {
        return;
    }
    if !outlook_open() {
        if pill {
            emit_card(app, false);
        }
        return;
    }
    if BUSY.swap(true, Ordering::AcqRel) {
        return;
    }
    let _busy_guard = BusyGuard(&BUSY);
    let per_inbox = { rt().shown.max(if auto { 30 } else { 0 }) };
    let result = outlook::run(outlook::list_script(per_inbox), TIMEOUT).await;
    drop(_busy_guard);
    match result {
        Ok(v) => {
            let listing: outlook::Listing = serde_json::from_value(v).unwrap_or_default();
            let mut all = listing.messages;
            all.sort_by(|a, b| b.date.cmp(&a.date));
            {
                let mut r = rt();
                r.last_unread = listing.unread;
                r.last = all.iter().take(r.shown).cloned().collect();
            }
            // What the pill just displayed joins Memory's index: no second look
            // at Outlook, and no body the user never saw. Off the async worker,
            // so a busy index never delays the card.
            let list = all.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || crate::memory::index_mail_messages(&list));
            if pill {
                emit_card(app, true);
            }
            triage(app, &all).await;
        }
        Err(RunError::NotRunning) if pill => emit_card(app, false),
        Err(e) => crate::log::line(format!("[mail] Outlook: {e}")),
    }
}

/// The automatic sorting: each message that arrived since it was turned on is looked at once
/// (VIPs, banned words, rules), and what it does goes in the journal.
async fn triage(app: &AppHandle, list: &[Message]) {
    let settings = rt().store.settings.clone();
    let (true, Some(since)) = (settings.auto_sort, settings.auto_sort_since) else { return };
    let mut fresh: Vec<Message> = {
        let r = rt();
        list.iter().filter(|m| m.date >= since && !r.store.is_seen(&m.id())).cloned().collect()
    };
    if fresh.is_empty() {
        return;
    }
    fresh.sort_by_key(|m| m.date);
    rt().store.mark_seen(&fresh.iter().map(Message::id).collect::<Vec<_>>());
    let needs_text = triage::needs_text(&settings);
    let mut changed = false;
    for m in &fresh {
        let mut facts = Facts {
            sender_name: m.sender_name.clone(),
            address: m.address.clone(),
            subject: m.subject.clone(),
            account: m.account.clone(),
            text: None,
        };
        if needs_text {
            facts.text = detail(m, 4000).await.map(|d| d.text);
        }
        if let Some(d) = triage::decide(&facts, &settings) {
            changed |= perform(&d.action, m, d.reason).await.is_ok();
        }
    }
    if changed && pill_on(app) {
        emit_card(app, true);
    }
}

/// Applies `action` to a message in Outlook, writes it in the journal and updates the card.
async fn perform(action: &Action, m: &Message, reason: Reason) -> Result<(), String> {
    let v = outlook::run(outlook::apply_script(&m.entry_id, &m.store_id, action), TIMEOUT)
        .await
        .map_err(|e| e.to_string())?;
    let after = v.get("entryId").and_then(Value::as_str).unwrap_or(&m.entry_id).to_string();
    let mut r = rt();
    r.store.record(JournalEntry {
        id: new_id(),
        date: now_ms(),
        account: m.account.clone(),
        store_id: m.store_id.clone(),
        entry_id: after,
        sender: sender_of(m),
        subject: m.subject.clone(),
        action: action.clone(),
        reason,
        undone: false,
    });
    let id = m.id();
    match action {
        Action::Junk | Action::Move(_) => {
            if r.last.iter().any(|x| x.id() == id && x.unread) {
                r.last_unread = (r.last_unread - 1).max(0);
            }
            r.last.retain(|x| x.id() != id);
        }
        Action::Important => r.last.iter_mut().filter(|x| x.id() == id).for_each(|x| x.flagged = true),
        Action::MarkRead => r.last.iter_mut().filter(|x| x.id() == id).for_each(|x| x.unread = false),
    }
    Ok(())
}

#[derive(Serialize, Deserialize, Default, Clone)]
pub struct Detail {
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub attachments: Vec<String>,
}

async fn detail(m: &Message, limit: usize) -> Option<Detail> {
    let v = outlook::run(outlook::detail_script(&m.entry_id, &m.store_id, limit), TIMEOUT).await.ok()?;
    let detail: Detail = serde_json::from_value(v).ok()?;
    // Miku has read this message's text: the preview can be searched without
    // Outlook or another run. The body itself stays where it was. Off the async
    // worker: a SQLite write never holds up the reply.
    if !detail.text.trim().is_empty() {
        let message = m.clone();
        let text = detail.text.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || crate::memory::index_mail_text(&message, &text));
    }
    Some(detail)
}

/// The messages the pill last read, for Memory's rebuild: a scan of what Miku
/// already has, not a new fetch.
pub fn memory_messages() -> Vec<Message> {
    rt().last.clone()
}

// ── The pill's commands ──────────────────────────────────────────────────────

/// Reads Outlook now (the card opened, Refresh).
#[tauri::command]
pub async fn mail_refresh(app: AppHandle) {
    poll(&app).await;
}

/// The card shows 12 more messages.
#[tauri::command]
pub async fn mail_more(app: AppHandle) {
    {
        let mut r = rt();
        r.shown = (r.shown + KEEP).min(MAX_SHOWN);
    }
    poll(&app).await;
}

/// Searches every inbox; nothing to search: the card's list.
#[tauri::command]
pub async fn mail_search(query: String, filter: Filter) -> Result<Vec<Message>, String> {
    let Some(dasl) = outlook::dasl(&Query::parse(&query), filter) else { return Ok(rt().last.clone()) };
    let v = outlook::run(outlook::search_script(&dasl, MAX_SHOWN), TIMEOUT).await.map_err(|e| e.to_string())?;
    let mut list = serde_json::from_value::<outlook::Listing>(v).unwrap_or_default().messages;
    list.sort_by(|a, b| b.date.cmp(&a.date));
    list.truncate(MAX_SHOWN);
    // The search showed them to Miku, so they are hers to remember.
    let index = list.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || crate::memory::index_mail_messages(&index));
    Ok(list)
}

/// A message's text (1,200 characters) and attachments, for the card.
#[tauri::command]
pub async fn mail_detail(message: Message) -> Result<Detail, String> {
    detail(&message, 1200).await.ok_or_else(|| "Outlook did not answer".to_string())
}

/// Opens the message (or a reply to it) in Outlook's own window. Nothing is sent.
#[tauri::command]
pub async fn mail_open(message: Message, reply: bool) -> Result<(), String> {
    let body = reply.then_some("");
    outlook::run(outlook::open_script(&message.entry_id, &message.store_id, body), TIMEOUT)
        .await
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// An action on a message, from the user's click in the card.
#[tauri::command]
pub async fn mail_act(app: AppHandle, message: Message, kind: String) -> Result<(), String> {
    match kind.as_str() {
        "read" => perform(&Action::MarkRead, &message, Reason::Manual).await?,
        "flag" => perform(&Action::Important, &message, Reason::Manual).await?,
        "unflag" => {
            outlook::run(outlook::unflag_script(&message.entry_id, &message.store_id), TIMEOUT)
                .await
                .map_err(|e| e.to_string())?;
            rt().last.iter_mut().filter(|x| x.id() == message.id()).for_each(|x| x.flagged = false);
        }
        "junk" => perform(&Action::Junk, &message, Reason::Manual).await?,
        "ignore" => {
            rt().store.add_banned(&message.address);
            perform(&Action::Junk, &message, Reason::Manual).await?;
        }
        "vip" => {
            rt().store.add_vip(&message.address);
            if !message.flagged {
                perform(&Action::Important, &message, Reason::Manual).await?;
            }
        }
        other => return Err(format!("unknown action {other}")),
    }
    emit_card(&app, true);
    Ok(())
}

// ── The Mail section's commands ──────────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TriageView {
    settings: Settings,
    journal: Vec<JournalEntry>,
    today: Value,
    windows: bool,
    outlook_open: bool,
}

#[tauri::command]
pub fn mail_triage() -> TriageView {
    let r = rt();
    let start_of_day = {
        let t = crate::platform::local_time();
        let secs_today = (t.hour * 3600 + t.minute * 60 + t.second) as i64;
        now_ms() - secs_today * 1000
    };
    let today: Vec<&JournalEntry> = r.store.journal.iter().filter(|e| e.date >= start_of_day && !e.undone).collect();
    TriageView {
        settings: r.store.settings.clone(),
        journal: r.store.journal.iter().take(100).cloned().collect(),
        today: json!({
            "sorted": today.len(),
            "junk": today.iter().filter(|e| e.action == Action::Junk).count(),
            "important": today.iter().filter(|e| e.action == Action::Important).count(),
        }),
        windows: cfg!(windows),
        outlook_open: outlook_open(),
    }
}

#[tauri::command]
pub async fn mail_triage_set(app: AppHandle, settings: Settings) {
    rt().store.set_settings(settings, now_ms());
    poll(&app).await;
}

#[tauri::command]
pub fn mail_journal_clear() {
    rt().store.clear_journal();
}

/// Puts back a message the journal shows as sorted.
#[tauri::command]
pub async fn mail_undo(app: AppHandle, id: String) -> Result<(), String> {
    let entry = rt().store.journal.iter().find(|e| e.id == id && !e.undone).cloned().ok_or("not found")?;
    outlook::run(outlook::undo_script(&entry.entry_id, &entry.store_id, &entry.action), TIMEOUT)
        .await
        .map_err(|e| e.to_string())?;
    rt().store.mark_undone(&id);
    poll(&app).await;
    Ok(())
}

// ── The chat's Mail switch ───────────────────────────────────────────────────

