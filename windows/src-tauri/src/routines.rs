//! Rutinitas Miku: "when this happens, do that".
//!
//! A routine is a name, a trigger (a local time on chosen weekdays, or an
//! event the island sees) and an action (remember a fact, show a notice, open
//! a link or a page, ask Miku). The routines live in Settings; this module
//! owns the clock that fires the scheduled ones. Event triggers are matched by
//! `routine_event`, called from the island when something happens.
//!
//! Firing is an event, not an action: this module emits `routine-fire` with
//! the routine, and the island runs the action where the capabilities are
//! (memory store, notice, browser). Nothing here runs a model by itself.

use std::collections::HashMap;
use std::path::PathBuf;
use std::time::Duration;

use chrono::{Datelike, NaiveDateTime, NaiveTime, Timelike};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::Shared;

/// The events a routine can listen for. "agent-done" fires when an agent's
/// turn finishes (island/hooks.ts, the Stop hook).
pub const EVENTS: [&str; 1] = ["agent-done"];

/// The hub pages a routine can open: page ids from src/hub/shell.ts.
pub const PAGES: [&str; 6] = ["home", "notes", "remember", "routines", "chat", "settingsView"];

fn yes() -> bool {
    true
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Routine {
    pub id: String,
    pub name: String,
    #[serde(default = "yes")]
    pub enabled: bool,
    pub trigger: Trigger,
    pub action: Action,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Trigger {
    /// A local clock time, every day or on the given weekdays (0 = Sunday).
    Schedule {
        /// "HH:MM", 24-hour local time.
        at: String,
        /// Weekdays the routine runs on, 0 = Sunday … 6 = Saturday. Empty
        /// means every day.
        #[serde(default)]
        days: Vec<u8>,
    },
    /// Something the island sees happen: one of `EVENTS`.
    Event { event: String },
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Action {
    /// Keep a fact (Miku Ingat).
    Remember { text: String },
    /// A notice on the island.
    Notify { title: String, body: String },
    /// Open a link in the browser.
    OpenUrl { url: String },
    /// Open a hub page by id (one of `PAGES`).
    OpenPage { page: String },
    /// Ask Miku over memory and show the answer as a notice.
    Ask { prompt: String },
}

impl Action {
    pub fn kind(&self) -> &'static str {
        match self {
            Action::Remember { .. } => "remember",
            Action::Notify { .. } => "notify",
            Action::OpenUrl { .. } => "openUrl",
            Action::OpenPage { .. } => "openPage",
            Action::Ask { .. } => "ask",
        }
    }
}

/// Checks a routine before it is kept. The UI validates too; this is the
/// second line so a hand-edited settings file can never make the scheduler
/// misbehave (a bad URL still opens nothing, a bad time simply never fires).
pub fn validate(routine: &Routine) -> Result<(), String> {
    if routine.id.trim().is_empty() {
        return Err("a routine needs an id".into());
    }
    if routine.name.trim().is_empty() {
        return Err("a routine needs a name".into());
    }
    match &routine.trigger {
        Trigger::Schedule { at, days } => {
            NaiveTime::parse_from_str(at.trim(), "%H:%M")
                .map_err(|_| format!("bad time {at:?}: use HH:MM"))?;
            if days.iter().any(|d| *d > 6) {
                return Err("weekdays are 0 (Sunday) to 6 (Saturday)".into());
            }
        }
        Trigger::Event { event } => {
            if !EVENTS.contains(&event.as_str()) {
                return Err(format!("unknown event {event:?}"));
            }
        }
    }
    match &routine.action {
        Action::Remember { text } | Action::Ask { prompt: text } => {
            if text.trim().is_empty() {
                return Err("the action needs some text".into());
            }
        }
        Action::Notify { title, .. } => {
            if title.trim().is_empty() {
                return Err("a notice needs a title".into());
            }
        }
        Action::OpenUrl { url } => {
            let url = url.trim();
            if !(url.starts_with("https://") || url.starts_with("http://")) {
                return Err(format!("bad url {url:?}: use http(s)://"));
            }
        }
        Action::OpenPage { page } => {
            if !PAGES.contains(&page.as_str()) {
                return Err(format!("unknown page {page:?}"));
            }
        }
    }
    Ok(())
}

/// A routine's minute index: two firings in one minute are one firing.
fn minute_index(now: NaiveDateTime) -> i64 {
    now.and_utc().timestamp().div_euclid(60)
}

/// The weekday number a routine's `days` speaks: 0 = Sunday … 6 = Saturday.
fn weekday_number(now: NaiveDateTime) -> u8 {
    now.weekday().num_days_from_sunday() as u8
}

/// Schedule routines whose minute is now and that have not already fired in
/// that minute. `last` maps routine id → minute index of its last firing.
pub fn due(routines: &[Routine], now: NaiveDateTime, last: &HashMap<String, i64>) -> Vec<Routine> {
    let minute = minute_index(now);
    let clock = format!("{:02}:{:02}", now.hour(), now.minute());
    let weekday = weekday_number(now);
    routines
        .iter()
        .filter(|routine| {
            // A hand-edited or stale shape never fires, whatever the clock says.
            if validate(routine).is_err() || !routine.enabled {
                return false;
            }
            let Trigger::Schedule { at, days } = &routine.trigger else {
                return false;
            };
            let Ok(wanted) = NaiveTime::parse_from_str(at.trim(), "%H:%M") else {
                return false;
            };
            if format!("{:02}:{:02}", wanted.hour(), wanted.minute()) != clock {
                return false;
            }
            if !days.is_empty() && !days.contains(&weekday) {
                return false;
            }
            last.get(&routine.id).copied() != Some(minute)
        })
        .cloned()
        .collect()
}

/// Event routines listening for `event`. No dedupe: the event happens once,
/// the routine runs once.
pub fn matching_event(routines: &[Routine], event: &str) -> Vec<Routine> {
    routines
        .iter()
        .filter(|routine| {
            validate(routine).is_ok()
                && routine.enabled
                && matches!(&routine.trigger, Trigger::Event { event: e } if e == event)
        })
        .cloned()
        .collect()
}

/// What a firing carries to the island: the routine and the moment it fired.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FirePayload {
    pub routine: Routine,
    /// "schedule", or the event's name ("agent-done").
    pub reason: String,
    /// Local date, "YYYY-MM-DD".
    pub date: String,
    /// Local time, "HH:MM".
    pub time: String,
}

impl FirePayload {
    pub fn new(routine: &Routine, reason: &str, now: NaiveDateTime) -> Self {
        Self {
            routine: routine.clone(),
            reason: reason.to_string(),
            date: now.format("%Y-%m-%d").to_string(),
            time: now.format("%H:%M").to_string(),
        }
    }
}

fn state_path() -> Option<PathBuf> {
    Some(crate::settings::local_dir().join("routines-state.json"))
}

fn load_last() -> HashMap<String, i64> {
    state_path()
        .and_then(|path| std::fs::read(path).ok())
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn save_last(last: &HashMap<String, i64>) {
    let Some(path) = state_path() else {
        return;
    };
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(bytes) = serde_json::to_vec(last) {
        let _ = std::fs::write(path, bytes);
    }
}

/// The clock: every 15 seconds, read the routines from Settings and fire the
/// ones whose minute has come. Its own thread, like memory's indexing, so a
/// slow disk never holds up the island.
pub fn start(app: AppHandle) {
    std::thread::spawn(move || {
        let mut last = load_last();
        loop {
            let routines = {
                let shared = app.state::<Shared>();
                let settings = shared
                    .settings
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                settings.routines.clone()
            };
            let now = chrono::Local::now().naive_local();
            let firings = due(&routines, now, &last);
            if !firings.is_empty() {
                let minute = minute_index(now);
                for routine in &firings {
                    last.insert(routine.id.clone(), minute);
                }
                // Keep the state file bounded: drop ids that no longer exist.
                last.retain(|id, _| routines.iter().any(|routine| &routine.id == id));
                save_last(&last);
                for routine in firings {
                    let _ = app.emit(
                        "routine-fire",
                        FirePayload::new(&routine, "schedule", now),
                    );
                }
            }
            std::thread::sleep(Duration::from_secs(15));
        }
    });
}

/// Called by the island when it sees something happen ("agent-done"). Matching
/// event routines fire straight away; returns how many were fired.
#[tauri::command]
pub fn routine_event(
    app: AppHandle,
    shared: State<'_, Shared>,
    event: String,
) -> Result<usize, String> {
    if !EVENTS.contains(&event.as_str()) {
        return Err(format!("unknown event {event:?}"));
    }
    let routines = {
        let settings = shared
            .settings
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        settings.routines.clone()
    };
    let firings = matching_event(&routines, &event);
    let now = chrono::Local::now().naive_local();
    for routine in &firings {
        let _ = app.emit("routine-fire", FirePayload::new(routine, &event, now));
    }
    Ok(firings.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::NaiveDate;

    fn routine(id: &str, trigger: Trigger) -> Routine {
        Routine {
            id: id.into(),
            name: format!("Routine {id}"),
            enabled: true,
            trigger,
            action: Action::Notify {
                title: "Hi".into(),
                body: String::new(),
            },
        }
    }

    fn at(date: &str, time: &str) -> NaiveDateTime {
        NaiveDateTime::parse_from_str(
            &format!("{date} {time}"),
            "%Y-%m-%d %H:%M:%S",
        )
        .unwrap()
        .with_second(0)
        .unwrap()
    }

    fn schedule(id: &str, clock: &str, days: Vec<u8>) -> Routine {
        routine(
            id,
            Trigger::Schedule {
                at: clock.into(),
                days,
            },
        )
    }

    #[test]
    fn a_scheduled_routine_fires_in_its_minute_and_not_another() {
        let routines = vec![schedule("a", "09:00", vec![]), schedule("b", "21:30", vec![])];
        let last = HashMap::new();
        let fired = due(&routines, at("2026-12-16", "09:00:15"), &last);
        assert_eq!(fired.len(), 1);
        assert_eq!(fired[0].id, "a");
        assert!(due(&routines, at("2026-12-16", "09:01:00"), &last).is_empty());
        assert!(due(&routines, at("2026-12-16", "08:59:59"), &last).is_empty());
        assert_eq!(due(&routines, at("2026-12-16", "21:30:59"), &last)[0].id, "b");
    }

    #[test]
    fn a_routine_fires_once_a_minute_even_across_ticks() {
        let routines = vec![schedule("a", "09:00", vec![])];
        let now = at("2026-12-16", "09:00:10");
        let mut last = HashMap::new();
        assert_eq!(due(&routines, now, &last).len(), 1);
        last.insert("a".to_string(), minute_index(now));
        // The next 15-second tick in the same minute does not fire it again.
        assert!(due(&routines, at("2026-12-16", "09:00:25"), &last).is_empty());
        // The next day at 09:00 it fires again.
        assert_eq!(due(&routines, at("2026-12-17", "09:00:00"), &last).len(), 1);
    }

    #[test]
    fn weekdays_pick_days_and_an_empty_list_means_every_day() {
        // 2026-12-16 is a Wednesday (3).
        let wednesday = vec![schedule("wed", "07:00", vec![3]), schedule("mon", "07:00", vec![1])];
        let fired = due(&wednesday, at("2026-12-16", "07:00:00"), &HashMap::new());
        assert_eq!(fired.len(), 1);
        assert_eq!(fired[0].id, "wed");
        let evens = vec![schedule("daily", "07:00", vec![])];
        for day in ["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-20"] {
            assert_eq!(due(&evens, at(day, "07:00:00"), &HashMap::new()).len(), 1, "{day}");
        }
        // Sunday is 0, Saturday is 6.
        let sunday = NaiveDate::from_ymd_opt(2026, 12, 20).unwrap();
        assert_eq!(sunday.weekday().num_days_from_sunday(), 0);
        assert_eq!(due(&[schedule("sun", "07:00", vec![0])], at("2026-12-20", "07:00:00"), &HashMap::new()).len(), 1);
    }

    #[test]
    fn a_switched_off_or_invalid_routine_never_fires() {
        let mut off = schedule("off", "09:00", vec![]);
        off.enabled = false;
        let bad_time = schedule("bad", "25:99", vec![]);
        let bad_day = schedule("day", "09:00", vec![9]);
        let event = routine("ev", Trigger::Event { event: "agent-done".into() });
        let fired = due(&[off, bad_time, bad_day, event], at("2026-12-16", "09:00:00"), &HashMap::new());
        assert!(fired.is_empty());
    }

    #[test]
    fn only_enabled_routines_for_the_event_fire() {
        let mut off = routine("off", Trigger::Event { event: "agent-done".into() });
        off.enabled = false;
        let routines = vec![
            routine("a", Trigger::Event { event: "agent-done".into() }),
            off,
            routine("other", Trigger::Event { event: "something-else".into() }),
            schedule("clock", "09:00", vec![]),
        ];
        let fired = matching_event(&routines, "agent-done");
        assert_eq!(fired.len(), 1);
        assert_eq!(fired[0].id, "a");
        assert!(matching_event(&routines, "nobody-listens").is_empty());
    }

    #[test]
    fn a_firing_carries_the_routine_and_the_local_moment() {
        let r = schedule("a", "09:05", vec![]);
        let payload = FirePayload::new(&r, "schedule", at("2026-12-16", "09:05:30"));
        assert_eq!(payload.routine.id, "a");
        assert_eq!(payload.reason, "schedule");
        assert_eq!(payload.date, "2026-12-16");
        assert_eq!(payload.time, "09:05");
        // On the wire the fields are camelCase and the trigger keeps its kind.
        let json = serde_json::to_value(&payload).unwrap();
        assert_eq!(json["routine"]["trigger"]["kind"], "schedule");
        assert_eq!(json["routine"]["trigger"]["at"], "09:05");
        assert_eq!(json["routine"]["action"]["kind"], "notify");
        assert_eq!(json["routine"]["enabled"], true);
    }

    #[test]
    fn what_is_kept_is_something_the_island_can_run() {
        // Round-trips from the shape the frontend writes.
        let raw = serde_json::json!({
            "id": "r1",
            "name": "Morning",
            "enabled": true,
            "trigger": { "kind": "schedule", "at": "08:00", "days": [1, 2, 3, 4, 5] },
            "action": { "kind": "remember", "text": "Plan the day" }
        });
        let parsed: Routine = serde_json::from_value(raw).unwrap();
        assert_eq!(parsed.action, Action::Remember { text: "Plan the day".into() });
        assert!(validate(&parsed).is_ok());
        // A missing enabled / days uses the defaults (on, every day).
        let minimal: Routine = serde_json::from_value(serde_json::json!({
            "id": "r2", "name": "Minimal",
            "trigger": { "kind": "schedule", "at": "08:00" },
            "action": { "kind": "openPage", "page": "home" }
        }))
        .unwrap();
        assert!(minimal.enabled);
        assert_eq!(minimal.trigger, Trigger::Schedule { at: "08:00".into(), days: vec![] });
    }

    #[test]
    fn validation_refuses_a_bad_time_url_page_event_or_empty_text() {
        let bad: Vec<Routine> = vec![
            Routine { name: " ".into(), ..schedule("a", "09:00", vec![]) },
            schedule("b", "9am", vec![]),
            schedule("c", "09:00", vec![7]),
            routine("d", Trigger::Event { event: "made-up".into() }),
            Routine { action: Action::Remember { text: "  ".into() }, ..schedule("e", "09:00", vec![]) },
            Routine { action: Action::Ask { prompt: String::new() }, ..schedule("f", "09:00", vec![]) },
            Routine { action: Action::Notify { title: " ".into(), body: String::new() }, ..schedule("g", "09:00", vec![]) },
            Routine { action: Action::OpenUrl { url: "javascript:alert(1)".into() }, ..schedule("h", "09:00", vec![]) },
            Routine { action: Action::OpenUrl { url: "mailto:someone@example.com".into() }, ..schedule("j", "09:00", vec![]) },
            Routine { action: Action::OpenPage { page: "nowhere".into() }, ..schedule("i", "09:00", vec![]) },
        ];
        for (i, candidate) in bad.iter().enumerate() {
            assert!(validate(candidate).is_err(), "case {i} should be refused");
        }
        let good = Routine {
            action: Action::OpenUrl { url: "https://miku.example".into() },
            ..schedule("ok", "09:00", vec![0, 6])
        };
        assert!(validate(&good).is_ok());
    }

    #[test]
    fn an_invalid_routine_never_fires_on_the_clock_or_an_event() {
        let mut broken = schedule("x", "09:00", vec![]);
        broken.action = Action::OpenUrl { url: "javascript:alert(1)".into() };
        let mut broken_event = routine("y", Trigger::Event { event: "agent-done".into() });
        broken_event.name = " ".into();
        let now = NaiveDate::from_ymd_opt(2026, 12, 16)
            .unwrap()
            .and_hms_opt(9, 0, 0)
            .unwrap();
        assert!(due(&[broken.clone(), broken_event.clone()], now, &HashMap::new()).is_empty());
        assert!(matching_event(&[broken, broken_event], "agent-done").is_empty());
    }
}
