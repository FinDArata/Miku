// Gmail, read-only, over IMAP with an app password (Google Account → Security
// → 2-Step Verification → App passwords). The account and the password live in
// the Credential Manager under `gmail-user` and `gmail-app-password` — keys the
// island's Settings form writes, like the calendar's iCal address — and the
// only host ever talked to is imap.gmail.com. Only the INBOX's envelope lines
// are read: EXAMINE opens the mailbox read-only and BODY.PEEK cannot mark a
// mail seen, so nothing here ever changes the account; the bodies stay on
// Google's server.
//
// The command answers one look now (the briefing and the Settings page ask
// it); the watch looks a minute apart and tells the island of arrivals. Its
// first look only sets its mark, so a mailbox already full of unread never
// replays as news — new mail is a higher UID than the mark (UIDs only grow),
// however old the unread above it is.

use std::sync::{Mutex, OnceLock, PoisonError};
use std::time::Duration;

use serde::Serialize;
use tauri::Emitter;

use crate::i18n::t;
use crate::secrets;

pub const USER_KEY: &str = "gmail-user";
pub const PASS_KEY: &str = "gmail-app-password";

/// Gmail's IMAP endpoint, and the port it answers on.
const HOST: &str = "imap.gmail.com";
/// One look, a minute apart: soon enough for mail landing while you are at
/// the PC, quiet enough to never knock on the door for nothing.
const POLL: Duration = Duration::from_secs(60);
/// The envelopes a look carries at most — a card reads a headline.
const SAMPLES: usize = 6;
/// The most envelopes Memory keeps from the looks so far, for a rebuild.
const KEPT: usize = 200;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct GmailMail {
    pub from: String,
    pub subject: String,
    /// The IMAP UID: stable, and only grows. Memory's source id, never sent.
    #[serde(skip)]
    pub(crate) uid: u32,
    /// The Date header, in Unix ms (now when it is missing or unreadable).
    #[serde(skip)]
    pub(crate) at: i64,
}

/// Every envelope a look has seen, so a rebuild can reindex Gmail without
/// knocking on Google again. Headers only: no body is ever here.
fn recent() -> &'static Mutex<Vec<GmailMail>> {
    static RECENT: OnceLock<Mutex<Vec<GmailMail>>> = OnceLock::new();
    RECENT.get_or_init(|| Mutex::new(Vec::new()))
}

fn remember(mails: &[GmailMail]) {
    let mut kept = recent().lock().unwrap_or_else(PoisonError::into_inner);
    for mail in mails {
        if let Some(existing) = kept.iter_mut().find(|m| m.uid == mail.uid) {
            *existing = mail.clone();
        } else {
            kept.push(mail.clone());
        }
    }
    if kept.len() > KEPT {
        kept.sort_by_key(|m| m.uid);
        let drop = kept.len() - KEPT;
        kept.drain(..drop);
    }
}

/// What Memory can reindex after a rebuild.
pub fn memory_headers() -> Vec<GmailMail> {
    recent().lock().unwrap_or_else(PoisonError::into_inner).clone()
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GmailCheck {
    /// Unread arrivals today — SINCE matches the day a mail came in.
    pub today: u32,
    /// Unread in the whole inbox.
    pub unread: u32,
    /// The newest unread of today, newest first.
    pub newest: Vec<GmailMail>,
    /// The highest unread UID: the watcher's mark, not the island's.
    #[serde(skip)]
    pub max_uid: u32,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GmailArrival {
    /// How many mails came in since the look before.
    pub count: u32,
    pub today: u32,
    /// The newest unseen arrival, when one of the new ones is unseen.
    pub mail: Option<GmailMail>,
}

/// One look, answering now: connect, open the inbox read-only, count, fetch
/// a few envelopes. Blocking — the command runs it on the blocking pool.
#[tauri::command]
pub async fn gmail_check() -> Result<GmailCheck, String> {
    tauri::async_runtime::spawn_blocking(fetch).await.map_err(|e| e.to_string())?
}

/// One look. Missing keys are the Settings page's to say; a refused login is
/// worded for the form, the rest pass through raw like the calendar's.
fn fetch() -> Result<GmailCheck, String> {
    let user = secrets::get(USER_KEY).ok_or_else(|| t("No Gmail account is set."))?;
    let pass = secrets::get(PASS_KEY).ok_or_else(|| t("No Gmail app password is set."))?;
    let tls = native_tls::TlsConnector::new().map_err(|e| e.to_string())?;
    let client = imap::connect((HOST, 993), HOST, &tls).map_err(|e| e.to_string())?;
    let mut session = client.login(&user, &pass).map_err(|(e, _)| login_error(&e.to_string()))?;
    let out = look(&mut session);
    let _ = session.logout();
    if let Ok(check) = &out {
        // Only what this look already fetched: headers, remembered for Memory.
        remember(&check.newest);
        crate::memory::index_gmail_headers(&check.newest);
    }
    out
}

/// A login Gmail refuses says so in the form's words; anything else is raw.
fn login_error(raw: &str) -> String {
    if raw.contains("AUTHENTICATEFAILED") || raw.contains("Invalid credentials") || raw.contains("password required") {
        t("Gmail refused the login — check the app password.")
    } else {
        raw.to_string()
    }
}

/// The counts and envelopes of one read-only look.
fn look(session: &mut imap::Session<native_tls::TlsStream<std::net::TcpStream>>) -> Result<GmailCheck, String> {
    // EXAMINE, not SELECT: the mailbox opens read-only, a mail read in Gmail
    // the moment before stays read and nothing here marks anything.
    session.examine("INBOX").map_err(|e| e.to_string())?;
    let all = session.uid_search("UNSEEN").map_err(|e| e.to_string())?;
    let unread = all.len() as u32;
    let max_uid = all.iter().copied().max().unwrap_or(0);
    let mut uids: Vec<u32> = session
        .uid_search(&format!("UNSEEN SINCE {}", imap_date()))
        .map_err(|e| e.to_string())?
        .into_iter()
        .collect();
    uids.sort_unstable_by(|a, b| b.cmp(a)); // newest first — UID order is arrival order
    let mut newest: Vec<GmailMail> = Vec::new();
    let set = uids.iter().take(SAMPLES).map(|u| u.to_string()).collect::<Vec<_>>().join(",");
    if !set.is_empty() {
        let fetches = session.uid_fetch(&set, "(UID BODY.PEEK[HEADER])").map_err(|e| e.to_string())?;
        for f in fetches.iter() {
            if let Some(header) = f.header() {
                let text = String::from_utf8_lossy(header);
                let at = header_value(&text, "DATE")
                    .and_then(|value| chrono::DateTime::parse_from_rfc2822(value.trim()).ok())
                    .map(|d| d.timestamp_millis())
                    .unwrap_or_else(|| crate::flow::store::now_ms() as i64);
                newest.push(GmailMail {
                    from: header_from(&text).unwrap_or_default(),
                    subject: header_subject(&text).unwrap_or_default(),
                    uid: f.uid.unwrap_or(0),
                    at,
                });
            }
        }
        // The responses come in sequence order, and the UIDs were given
        // newest first: turn the list back over.
        newest.reverse();
    }
    Ok(GmailCheck { today: uids.len() as u32, unread, newest, max_uid })
}

/// The watch: one look a minute while the account is linked, silent otherwise.
pub fn start(app: tauri::AppHandle) {
    let spawned = std::thread::Builder::new()
        .name("miku-gmail".into())
        .spawn(move || watch(&app));
    if let Err(err) = spawned {
        crate::log::line(format!("gmail: no thread: {err}"));
    }
}

fn watch(app: &tauri::AppHandle) {
    // The highest unread UID already seen. The first look only sets it.
    let mut seen: u32 = 0;
    let mut started = false;
    loop {
        std::thread::sleep(POLL);
        if secrets::get(USER_KEY).is_none() || secrets::get(PASS_KEY).is_none() {
            started = false;
            continue;
        }
        match fetch() {
            Ok(check) => {
                let _ = app.emit_to(crate::island::WINDOW_LABEL, "gmail-status", check.clone());
                if !started {
                    started = true;
                    seen = check.max_uid;
                    crate::log::line(format!("gmail: watching, {} unread, {} today", check.unread, check.today));
                } else if check.max_uid > seen {
                    let count = check.max_uid - seen;
                    seen = check.max_uid;
                    crate::log::line(format!("gmail: {count} new, {} unread", check.unread));
                    let _ = app.emit_to(
                        crate::island::WINDOW_LABEL,
                        "gmail-new",
                        GmailArrival { count, today: check.today, mail: check.newest.into_iter().next() },
                    );
                }
            }
            Err(err) => {
                crate::log::line(format!("gmail: {err}"));
                let _ = app.emit_to(crate::island::WINDOW_LABEL, "gmail-error", err);
            }
        }
    }
}

/// Today, as IMAP's SEARCH SINCE reads it: "02-Dec-2026".
fn imap_date() -> String {
    chrono::Local::now().format("%d-%b-%Y").to_string()
}

// ── The envelope's words ─────────────────────────────────────────────────────

/// One header's value out of a fetched header block, folded lines joined
/// (RFC 5322 §2.2.3: a line starting with space or tab continues the one
/// above). The search stops at the next header of another name.
fn header_value(headers: &str, name: &str) -> Option<String> {
    let mut value: Option<String> = None;
    for line in headers.lines() {
        if line.starts_with(' ') || line.starts_with('\t') {
            if let Some(v) = &mut value {
                // Unfolding only removes the line break: the space the fold
                // carried stays, and the words of a subject keep apart.
                v.push_str(line);
            }
            continue;
        }
        match line.split_once(':') {
            Some((n, v)) if n.eq_ignore_ascii_case(name) => value = Some(v.trim().to_string()),
            _ => {
                // Another header, or the block's end: the value is whole.
                if value.is_some() {
                    break;
                }
            }
        }
    }
    value
}

/// The sender as a card reads it: the display name when there is one, the
/// address when there is not. Either may wear encoded-words.
fn header_from(headers: &str) -> Option<String> {
    let raw = header_value(headers, "FROM")?;
    let name = match (raw.find('<'), raw.rfind('>')) {
        (Some(a), Some(b)) if b > a => {
            let n = raw[..a].trim();
            (!n.is_empty()).then(|| decode_words(n))
        }
        _ => None,
    };
    Some(name.filter(|n| !n.is_empty()).unwrap_or_else(|| decode_words(raw.trim())))
}

/// The subject, with its encoded-words read.
fn header_subject(headers: &str) -> Option<String> {
    header_value(headers, "SUBJECT").map(|s| decode_words(&s))
}

/// One encoded-word's bytes: the B encoding is base64, the Q one is
/// quoted-printable with `_` standing for the space.
fn word_bytes(kind: char, text: &str) -> Option<Vec<u8>> {
    match kind {
        'B' | 'b' => base64::decode(text).ok(),
        'Q' | 'q' => Some(q_decode(text)),
        _ => None,
    }
}

/// Quoted-printable's Q form: `=XX` is one byte, `_` is the space.
fn q_decode(s: &str) -> Vec<u8> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'_' => {
                out.push(b' ');
                i += 1;
            }
            b'=' if i + 2 < bytes.len() => match std::str::from_utf8(&bytes[i + 1..i + 3])
                .ok()
                .and_then(|hex| u8::from_str_radix(hex, 16).ok())
            {
                Some(b) => {
                    out.push(b);
                    i += 3;
                }
                None => {
                    out.push(bytes[i]);
                    i += 1;
                }
            },
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    out
}

/// The bytes, in the charset the encoded-word named. The ones a personal
/// inbox keeps: UTF-8, us-ascii, Latin-1 and its Windows superset — every
/// byte one character. Anything else reads as UTF-8, best effort.
fn charset_bytes(name: &str, bytes: Vec<u8>) -> String {
    let name = name.trim().to_ascii_lowercase();
    if name.is_empty() || name == "utf-8" || name == "us-ascii" || name == "ascii" {
        return String::from_utf8_lossy(&bytes).into_owned();
    }
    if name.starts_with("iso-8859-") || name == "windows-1252" {
        return bytes.into_iter().map(char::from).collect();
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

/// Parses `=?charset?B?text?=` from the front of `s`: the parts, and how far
/// it reaches. A `=?` that is not one — the scan just moves past it.
fn encoded_word(s: &str) -> Option<(String, char, String, usize)> {
    let rest = &s[2..];
    let c1 = rest.find('?')?;
    let charset = &rest[..c1];
    let rest2 = &rest[c1 + 1..];
    let kind = rest2.chars().next()?;
    if !matches!(kind, 'B' | 'b' | 'Q' | 'q') {
        return None;
    }
    let rest3 = &rest2[1..];
    if !rest3.starts_with('?') {
        return None;
    }
    let rest4 = &rest3[1..];
    let end = rest4.find("?=")?;
    // "=?" + charset + "?" + kind + "?" + text + "?="
    Some((charset.to_string(), kind, rest4[..end].to_string(), 2 + c1 + 3 + end + 2))
}

/// RFC 2047's encoded-words, as subjects wear them, read into plain text.
/// Whitespace between two encoded-words is not the subject's; whitespace
/// anywhere else is. A `=?` that never closes stays as written.
fn decode_words(s: &str) -> String {
    let mut out = String::new();
    let mut space = String::new(); // whitespace seen, not yet placed
    let mut last_was_word = false;
    let mut i = 0usize;
    while i < s.len() {
        if s[i..].starts_with("=?") {
            if let Some((charset, kind, text, used)) = encoded_word(&s[i..]) {
                if !last_was_word {
                    out.push_str(&space);
                }
                space.clear();
                out.push_str(&charset_bytes(&charset, word_bytes(kind, &text).unwrap_or_default()));
                last_was_word = true;
                i += used;
                continue;
            }
        }
        let c = s[i..].chars().next().unwrap_or('\u{fffd}');
        if c.is_whitespace() {
            space.push(c);
        } else {
            out.push_str(&space);
            space.clear();
            out.push(c);
            last_was_word = false;
        }
        i += c.len_utf8();
    }
    out.push_str(&space);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn imap_date_is_day_month_year() {
        let d = imap_date();
        assert_eq!(d.len(), 11, "{d}");
        assert!(d.ends_with(&format!("-{}", chrono::Local::now().format("%Y"))), "{d}");
    }

    #[test]
    fn a_header_value_joins_its_folded_lines() {
        let headers = "From: rin@example.co.jp\r\nSubject: Rapat\r\n desain\r\n pagi\r\nTo: lain@example.co.jp\r\n\r\n";
        assert_eq!(header_value(headers, "SUBJECT").as_deref(), Some("Rapat desain pagi"));
        assert_eq!(header_value(headers, "FROM").as_deref(), Some("rin@example.co.jp"));
        assert_eq!(header_value(headers, "TO").as_deref(), Some("lain@example.co.jp"));
        assert_eq!(header_value(headers, "CC"), None);
    }

    #[test]
    fn header_names_are_read_case_insensitively() {
        assert_eq!(header_value("subject: Halo\r\n", "SUBJECT").as_deref(), Some("Halo"));
    }

    #[test]
    fn the_sender_reads_as_the_name_when_there_is_one() {
        assert_eq!(header_from("From: Rin Nakamura <rin@example.co.jp>\r\n").as_deref(), Some("Rin Nakamura"));
        // The address alone, when that is all there is.
        assert_eq!(header_from("From: rin@example.co.jp\r\n").as_deref(), Some("rin@example.co.jp"));
        // A display name wearing encoded-words is read.
        let enc = base64::encode("りん");
        assert_eq!(header_from(&format!("From: =?utf-8?B?{enc}?= <rin@example.co.jp>\r\n")).as_deref(), Some("りん"));
    }

    #[test]
    fn encoded_words_read_in_both_encodings() {
        let enc = base64::encode("あて");
        assert_eq!(decode_words(&format!("=?utf-8?B?{enc}?=")), "あて");
        assert_eq!(decode_words("=?utf-8?Q?a_b?= dunia"), "a b dunia");
        // Latin-1: one byte, one character.
        assert_eq!(decode_words("=?iso-8859-1?Q?caf=E9?="), "café");
    }

    #[test]
    fn words_run_together_lose_their_space() {
        let a = base64::encode("h");
        let b = base64::encode("a");
        assert_eq!(decode_words(&format!("=?utf-8?B?{a}?= =?utf-8?B?{b}?=")), "ha");
        // But a plain word keeps its space on both sides.
        let c = base64::encode("X");
        assert_eq!(decode_words(&format!("Re: =?utf-8?B?{c}?= dunia")), "Re: X dunia");
    }

    #[test]
    fn plain_text_passes_through_unread() {
        assert_eq!(decode_words("Rapat, pagi"), "Rapat, pagi");
        // An =? that never closes is just text.
        assert_eq!(decode_words("apa itu =?bukan"), "apa itu =?bukan");
    }

    #[test]
    fn a_refused_login_is_worded_for_the_form() {
        assert_eq!(
            login_error("[ALERT] Application-specific password required: https://support.google.com"),
            t("Gmail refused the login — check the app password.")
        );
        assert_eq!(login_error("connection closed"), "connection closed");
    }
}
