// Hand-off: what the user hands to an agent from the island (Today, Mail, the
// Notetaker), run headless in the project folder they picked, and watched from
// the same island.
//
// One run at a time, first come first served: a run is a `claude -p` process in
// the project folder (claude_code::spawn_folder), its stdout and stderr written
// to `local_dir()/Sessions/<id>/{meta.json,stdout.log,stderr.log}`. Nothing
// here approves anything: Claude Code asks its own permission questions, which
// go through the approval card that already exists (its hooks are the user's).
// Cancelling kills the whole process tree — a Claude Code run is a Node script
// with children, and killing the first child alone leaves the rest working.
//
// The session documents Memory indexes are written by the island (memory_put,
// source "agent", meta.kind "handoff"): only the session's own summary reaches
// the index, never the log.

use std::collections::VecDeque;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::i18n::t;
use crate::{claude_code, flow, platform, settings};

/// At most this many sessions are kept on disk.
const KEEP_SESSIONS: usize = 100;
/// How much of a prompt is kept, in characters.
const MAX_PROMPT: usize = 20_000;
/// How much of the final answer is kept for the card and Memory.
const MAX_RESULT: usize = 2_000;
/// The most recent project folders offered in the sheet.
const RECENT_FOLDERS: usize = 6;

/// `queued`, `running`, then one of `finished`, `error`, `cancelled`. The
/// island shows them as they are.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub id: String,
    /// "claude": the only agent a hand-off runs itself for now.
    pub agent: String,
    pub agent_name: String,
    /// The folder the run works in, as the user picked it.
    pub project: String,
    pub title: String,
    /// The prompt as the sheet had it (the user may have edited it).
    pub prompt: String,
    pub status: String,
    /// Unix ms.
    pub started_at: u64,
    pub ended_at: Option<u64>,
    /// The answer's text, or why the run failed.
    pub result: Option<String>,
    pub error: Option<String>,
}

impl Session {
    fn project_name(&self) -> String {
        // Both separators, on every OS: a session may have been written on the
        // other one (the folder string is what the user picked).
        let clean = self.project.trim_end_matches(|c| c == '/' || c == '\\');
        let name = match clean.rfind(|c| c == '/' || c == '\\') {
            Some(cut) => &clean[cut + 1..],
            None => clean,
        };
        if name.is_empty() {
            self.project.clone()
        } else {
            name.to_string()
        }
    }

    /// "Claude Code · miku" — what the Agents page shows.
    pub fn label(&self) -> String {
        format!("{} · {}", self.agent_name, self.project_name())
    }
}

/// A run in flight: its process id, and whether its Cancel was pressed.
struct Running {
    id: String,
    pid: u32,
    cancelled: bool,
}

pub struct Handoff {
    sessions: Mutex<Vec<Session>>,
    queue: Mutex<VecDeque<String>>,
    running: Mutex<Option<Running>>,
    /// Whether the one worker thread is up.
    alive: Mutex<bool>,
    /// Whether the session metas have been read from disk.
    loaded: Mutex<bool>,
    /// Session ids are unique even when two hand-offs start in the same ms.
    counter: AtomicU64,
}

pub fn init() -> Arc<Handoff> {
    Arc::new(Handoff {
        sessions: Mutex::new(Vec::new()),
        queue: Mutex::new(VecDeque::new()),
        running: Mutex::new(None),
        alive: Mutex::new(false),
        loaded: Mutex::new(false),
        counter: AtomicU64::new(0),
    })
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Where a session's files live.
fn dir(id: &str) -> PathBuf {
    settings::local_dir().join("Sessions").join(id)
}

/// A session id safe to use as a folder name (the page sends only ids this
/// module wrote, but a path built from an argument is still checked).
fn safe_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

impl Handoff {
    /// Reads the metas once, and marks runs the last Miku left behind as
    /// failed: they are not running any more.
    fn ensure_loaded(&self) {
        let mut loaded = lock(&self.loaded);
        if *loaded {
            return;
        }
        let folder = settings::local_dir().join("Sessions");
        let mut read: Vec<Session> = Vec::new();
        if let Ok(entries) = std::fs::read_dir(&folder) {
            for entry in entries.flatten() {
                let Ok(text) = std::fs::read_to_string(entry.path().join("meta.json")) else { continue };
                let Ok(mut session) = serde_json::from_str::<Session>(&text) else { continue };
                if session.status == "queued" || session.status == "running" {
                    session.status = "error".into();
                    session
                        .error
                        .get_or_insert_with(|| t("Miku stopped before this hand-off finished.").to_string());
                    session.ended_at.get_or_insert_with(now_ms);
                    let _ = write_meta(&session);
                }
                read.push(session);
            }
        }
        read.sort_by(|a, b| b.started_at.cmp(&a.started_at).then_with(|| b.id.cmp(&a.id)));
        read.truncate(KEEP_SESSIONS);
        *lock(&self.sessions) = read;
        *loaded = true;
    }

    fn get(&self, id: &str) -> Option<Session> {
        self.ensure_loaded();
        lock(&self.sessions).iter().find(|s| s.id == id).cloned()
    }

    fn all(&self) -> Vec<Session> {
        self.ensure_loaded();
        lock(&self.sessions).clone()
    }

    fn update(&self, session: &Session) {
        {
            let mut all = lock(&self.sessions);
            match all.iter_mut().find(|s| s.id == session.id) {
                Some(slot) => *slot = session.clone(),
                None => all.insert(0, session.clone()),
            }
        }
        let _ = write_meta(session);
    }

    /// Starts the worker if it is not up. It runs the queue until it is empty.
    fn ensure_worker(self: &Arc<Self>) {
        let mut alive = lock(&self.alive);
        if *alive {
            return;
        }
        *alive = true;
        let this = self.clone();
        std::thread::spawn(move || loop {
            let next = lock(&this.queue).pop_front();
            let Some(id) = next else {
                // Checked under the same lock a push takes: a start that
                // arrived just now is not lost.
                let mut alive = lock(&this.alive);
                if lock(&this.queue).is_empty() {
                    *alive = false;
                    return;
                }
                continue;
            };
            this.run(&id);
        });
    }

    /// Runs one session, then returns: the worker takes the next from there.
    fn run(&self, id: &str) {
        let Some(mut session) = self.get(id) else { return };
        // Cancelled while it waited: nothing to start.
        if session.status == "cancelled" {
            return;
        }
        session.status = "running".into();
        session.started_at = now_ms();
        self.update(&session);

        let folder = dir(id);
        if let Err(err) = std::fs::create_dir_all(&folder) {
            return self.fail(&mut session, err.to_string());
        }
        let Some(exe) = claude_code::exe() else {
            return self.fail(&mut session, t("Claude Code is not installed.").to_string());
        };
        let out = folder.join("stdout.log");
        let err = folder.join("stderr.log");
        let mut child = match claude_code::spawn_folder(exe.parent(), Path::new(&session.project), &out, &err) {
            Ok(child) => child,
            Err(why) => {
                let text = crate::i18n::tf(
                    "Could not start {tool}: {error}",
                    &[("tool", "Claude Code"), ("error", &why.to_string())],
                );
                return self.fail(&mut session, text);
            }
        };
        let pid = child.id();
        *lock(&self.running) = Some(Running { id: id.to_string(), pid, cancelled: false });
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(session.prompt.as_bytes());
            // Dropping it closes the pipe: Claude Code starts answering.
        }
        // A Cancel pressed between the spawn and here has no pid to kill yet.
        let cancelled = lock(&self.running).as_ref().is_some_and(|r| r.id == id && r.cancelled);
        if cancelled {
            platform::kill_process_tree(pid);
        }
        let status = child.wait();
        let cancelled = lock(&self.running).as_ref().is_some_and(|r| r.id == id && r.cancelled);
        *lock(&self.running) = None;

        session.ended_at = Some(now_ms());
        if cancelled {
            session.status = "cancelled".into();
            session.error = None;
            self.update(&session);
            return;
        }
        match status {
            Ok(status) if status.success() => {
                let text = std::fs::read_to_string(&out).unwrap_or_default();
                match result_of(&text) {
                    Some(answer) => {
                        session.status = "finished".into();
                        session.result = Some(answer.chars().take(MAX_RESULT).collect());
                        session.error = None;
                        self.update(&session);
                    }
                    None => self.fail(&mut session, t("Claude Code gave no answer.").to_string()),
                }
            }
            Ok(_) => {
                let text = std::fs::read_to_string(&err).unwrap_or_default();
                let why = last_line(&text);
                let text = if why.is_empty() { t("Claude Code could not answer.").to_string() } else { why };
                self.fail(&mut session, text);
            }
            Err(why) => self.fail(&mut session, why.to_string()),
        }
    }

    fn fail(&self, session: &mut Session, why: String) {
        session.status = "error".into();
        session.error = Some(why.chars().take(MAX_RESULT).collect());
        session.ended_at = Some(now_ms());
        self.update(session);
    }

    fn cancel(&self, id: &str) -> Result<(), String> {
        let Some(mut session) = self.get(id) else { return Err(t("No such hand-off.").into()) };
        if session.status == "cancelled" || session.status == "finished" || session.status == "error" {
            return Ok(());
        }
        // Still in line: it never starts.
        if session.status == "queued" {
            {
                let mut all = lock(&self.sessions);
                let mut queue = lock(&self.queue);
                cancel_queued(&mut all, &mut queue, id, now_ms());
            }
            session = self.get(id).unwrap_or(session);
            self.update(&session);
            return Ok(());
        }
        // Running: the whole tree goes. The worker sees the exit and writes
        // "cancelled" itself.
        if let Some(running) = lock(&self.running).as_mut().filter(|r| r.id == id) {
            running.cancelled = true;
            platform::kill_process_tree(running.pid);
        }
        Ok(())
    }
}

/// A queued session cancelled: out of the line, and marked so it never starts.
fn cancel_queued(sessions: &mut [Session], queue: &mut VecDeque<String>, id: &str, now: u64) -> bool {
    let Some(session) = sessions.iter_mut().find(|s| s.id == id) else { return false };
    if session.status != "queued" {
        return false;
    }
    queue.retain(|x| x != id);
    session.status = "cancelled".into();
    session.ended_at = Some(now);
    true
}

fn now_ms() -> u64 {
    crate::flow::store::now_ms()
}

fn write_meta(session: &Session) -> std::io::Result<()> {
    let folder = dir(&session.id);
    platform::ensure_private_dir(&folder)?;
    let text = serde_json::to_string_pretty(session)?;
    let tmp = folder.join("meta.json.tmp");
    std::fs::write(&tmp, text)?;
    std::fs::rename(tmp, folder.join("meta.json"))
}

/// The answer from `claude -p --output-format json`'s output, or None.
fn result_of(stdout: &str) -> Option<String> {
    let json: serde_json::Value = serde_json::from_str(stdout.trim()).ok()?;
    let text = json.get("result").and_then(|v| v.as_str()).unwrap_or("").trim();
    if json.get("is_error").and_then(|v| v.as_bool()).unwrap_or(false) || text.is_empty() {
        return None;
    }
    Some(text.to_string())
}

/// The last non-empty line, without terminal colours.
fn last_line(text: &str) -> String {
    let raw = text.lines().map(str::trim).filter(|line| !line.is_empty()).last().unwrap_or("");
    let mut clean = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' && chars.peek() == Some(&'[') {
            chars.next();
            for c in chars.by_ref() {
                if c.is_ascii_alphabetic() {
                    break;
                }
            }
        } else {
            clean.push(c);
        }
    }
    clean
}

/// A session's files still exist, and its id is one this module wrote.
fn checked_dir(id: &str) -> Result<PathBuf, String> {
    if !safe_id(id) {
        return Err(t("No such hand-off.").into());
    }
    let folder = dir(id);
    if !folder.is_dir() {
        return Err(t("No such hand-off.").into());
    }
    Ok(folder)
}

// ── Commands ──────────────────────────────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInfo {
    pub id: &'static str,
    pub name: &'static str,
    pub installed: bool,
    /// The executable's path when it is installed (shown, never run by the page).
    pub exe: Option<String>,
}

/// The agents a hand-off can run: Claude Code for now.
#[tauri::command]
pub fn handoff_agents() -> Vec<AgentInfo> {
    let exe = claude_code::exe();
    vec![AgentInfo {
        id: "claude",
        name: "Claude Code",
        installed: exe.is_some(),
        exe: exe.map(|p| p.to_string_lossy().into_owned()),
    }]
}

/// The project folders of the last hand-offs, newest first.
#[tauri::command]
pub fn handoff_recents(handoff: State<'_, Arc<Handoff>>) -> Vec<String> {
    let mut seen = Vec::new();
    for session in handoff.all() {
        if session.project.is_empty() || seen.contains(&session.project) {
            continue;
        }
        seen.push(session.project);
        if seen.len() >= RECENT_FOLDERS {
            break;
        }
    }
    seen
}

/// Every session, newest first.
#[tauri::command]
pub fn handoff_sessions(handoff: State<'_, Arc<Handoff>>) -> Vec<Session> {
    handoff.all()
}

/// Starts a hand-off and returns the session as it is queued. The folder must
/// exist and the prompt must be something; nothing is approved by this call.
#[tauri::command]
pub fn handoff_start(
    app: AppHandle,
    handoff: State<'_, Arc<Handoff>>,
    project: String,
    prompt: String,
) -> Result<Session, String> {
    if claude_code::exe().is_none() {
        return Err(t("Claude Code is not installed.").into());
    }
    let project = project.trim().to_string();
    if project.is_empty() {
        return Err(t("Pick a project folder.").into());
    }
    if !Path::new(&project).is_dir() {
        return Err(t("That folder does not exist.").into());
    }
    let prompt = prompt.trim().to_string();
    if prompt.is_empty() {
        return Err(t("Write what the agent should do.").into());
    }
    let inner = handoff.inner().clone();
    inner.ensure_loaded();
    let stamp = now_ms();
    let id = format!("{stamp}-{:04x}", inner.counter.fetch_add(1, Ordering::Relaxed) & 0xffff);
    let mut session = Session {
        id,
        agent: "claude".into(),
        agent_name: "Claude Code".into(),
        project,
        title: String::new(),
        prompt: prompt.chars().take(MAX_PROMPT).collect(),
        status: "queued".into(),
        started_at: stamp,
        ended_at: None,
        result: None,
        error: None,
    };
    session.title = session.label();
    inner.update(&session);
    lock(&inner.queue).push_back(session.id.clone());
    inner.ensure_worker();
    let _ = app.emit_to(crate::island::WINDOW_LABEL, "handoff-changed", &session.id);
    Ok(session)
}

/// Cancel: a queued run never starts; a running one loses its whole tree.
#[tauri::command]
pub fn handoff_cancel(app: AppHandle, handoff: State<'_, Arc<Handoff>>, id: String) -> Result<(), String> {
    let inner = handoff.inner().clone();
    inner.cancel(&id)?;
    let _ = app.emit_to(crate::island::WINDOW_LABEL, "handoff-changed", &id);
    Ok(())
}

/// Shows a session's folder, or its log file, in the file manager.
#[tauri::command]
pub fn handoff_reveal(handoff: State<'_, Arc<Handoff>>, id: String, what: String) -> Result<(), String> {
    let folder = checked_dir(&id)?;
    handoff.get(&id).ok_or_else(|| t("No such hand-off.").to_string())?;
    if what == "log" {
        let log = folder.join("stdout.log");
        let path = if log.exists() { log } else { folder.join("stderr.log") };
        if path.exists() {
            platform::reveal_file(&path);
        } else {
            platform::reveal_folder(&folder.to_string_lossy());
        }
    } else {
        platform::reveal_folder(&folder.to_string_lossy());
    }
    Ok(())
}

/// Copies a finished run's answer to the clipboard.
#[tauri::command]
pub fn handoff_copy_result(handoff: State<'_, Arc<Handoff>>, id: String) -> Result<bool, String> {
    let session = handoff.get(&id).ok_or_else(|| t("No such hand-off.").to_string())?;
    let text = session.result.or(session.error).ok_or_else(|| t("Nothing to copy yet.").to_string())?;
    Ok(flow::paste::copy(&text))
}

/// The hub's Notetaker hands a note over: the island opens its sheet with the
/// context, brought to the front whether it was folded or not.
#[tauri::command]
pub fn handoff_from(app: AppHandle, context: serde_json::Value) {
    if let Some(win) = crate::island::window(&app) {
        platform::set_activating(&win, true);
        platform::bring_to_foreground(&win);
    }
    let _ = app.emit_to(crate::island::WINDOW_LABEL, "open-handoff", context);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_id_this_module_wrote_reaches_a_folder() {
        assert!(safe_id("1700000000000-00af"));
        assert!(!safe_id(""));
        assert!(!safe_id("../.."));
        assert!(!safe_id("a/b"));
        assert!(!safe_id("a\\b"));
        assert!(!safe_id(&"a".repeat(65)));
    }

    #[test]
    fn the_answer_comes_from_the_result_field_and_a_failure_is_not_one() {
        assert_eq!(result_of(r#"{"result":" Done! ","is_error":false}"#).as_deref(), Some("Done!"));
        assert_eq!(result_of(r#"{"result":"","is_error":false}"#), None);
        assert_eq!(result_of(r#"{"result":"No","is_error":true}"#), None);
        assert_eq!(result_of("not json"), None);
    }

    #[test]
    fn the_last_stderr_line_is_the_reason() {
        assert_eq!(last_line("\x1b[31mboom\x1b[0m\n\n"), "boom");
        assert_eq!(last_line(""), "");
        assert_eq!(last_line("one\ntwo\n"), "two");
    }

    #[test]
    fn the_label_is_the_agent_and_the_project() {
        let session = Session {
            id: "1".into(),
            agent: "claude".into(),
            agent_name: "Claude Code".into(),
            project: r"D:\CODEX\Apk PC\kanon".into(),
            title: String::new(),
            prompt: "p".into(),
            status: "queued".into(),
            started_at: 0,
            ended_at: None,
            result: None,
            error: None,
        };
        assert_eq!(session.project_name(), "kanon");
        assert_eq!(session.label(), "Claude Code · kanon");
        // The same folder written the other way still names the project.
        let posix = Session { project: "/home/me/miku/".into(), ..session };
        assert_eq!(posix.project_name(), "miku");
        let bare = Session { project: "miku".into(), ..posix };
        assert_eq!(bare.project_name(), "miku");
    }

    #[test]
    fn a_queued_session_is_cancelled_without_starting() {
        let mut sessions = vec![Session {
            id: "1700000000000-0001".into(),
            agent: "claude".into(),
            agent_name: "Claude Code".into(),
            project: "miku".into(),
            title: "t".into(),
            prompt: "p".into(),
            status: "queued".into(),
            started_at: 0,
            ended_at: None,
            result: None,
            error: None,
        }];
        let mut queue = VecDeque::from([sessions[0].id.clone()]);
        let id = sessions[0].id.clone();
        let before = now_ms();
        assert!(cancel_queued(&mut sessions, &mut queue, &id, before));
        assert!(queue.is_empty(), "it never starts");
        assert_eq!(sessions[0].status, "cancelled");
        assert_eq!(sessions[0].ended_at, Some(before));
        // Cancelling it again changes nothing.
        assert!(!cancel_queued(&mut sessions, &mut queue, &id, 0));
    }
}
