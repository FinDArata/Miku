// The sources Rust reads for the index. Nothing here fetches anything: the
// notes are the Notetaker's own note.json files, and the mail and Gmail
// documents are built from what Miku already read for the pill or the chat.
//
// A long transcript becomes chunks of about 1200 characters overlapping the
// next by 200, all under the same source_id, so a search finds the paragraph
// and the page still opens one note.

use std::collections::HashSet;

use serde_json::json;

use super::store::{doc_id, is_source, MemoryDoc, Store};
use crate::notes::Note;

/// Target chunk and overlap, in characters.
const CHUNK: usize = 1200;
const OVERLAP: usize = 200;
/// A mail preview is the text Miku read, not the whole message.
const PREVIEW: usize = 2000;

/// Reads every note the Notetaker wrote, and brings the index in step: new
/// notes in, changed notes updated, deleted notes dropped, untouched ones
/// skipped by their hash.
pub fn index_notes(store: &mut Store, now: i64) -> rusqlite::Result<()> {
    index_notes_at(store, &crate::notes::folder(), now)
}

/// What one scan of the Notes folder found.
struct NoteScan {
    notes: Vec<Note>,
    /// Note ids whose note.json was read, or whose folder exists but could not
    /// be read: neither may have its indexed documents deleted.
    keep: HashSet<String>,
    /// False when the folder itself could not be read: no deletion at all.
    complete: bool,
}

fn scan_notes(folder: &std::path::Path) -> NoteScan {
    let mut scan = NoteScan { notes: Vec::new(), keep: HashSet::new(), complete: false };
    let Ok(entries) = std::fs::read_dir(folder) else {
        return scan;
    };
    scan.complete = true;
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        // The directory name is the note id; it is what a failed read must
        // still protect from the delete step below.
        let name = entry.file_name().to_string_lossy().to_string();
        match read_note(&dir.join("note.json")) {
            Ok(Some(note)) => {
                scan.keep.insert(note.id.clone());
                scan.notes.push(note);
            }
            // A file that is not there (or a note still being written) is kept
            // as it is: only a folder that is gone means the note is deleted.
            Ok(None) | Err(_) => {
                scan.keep.insert(name);
            }
        }
    }
    scan
}

/// `note.json`: Ok(Some(note)) when readable, Ok(None) when missing, Err when
/// it exists but cannot be read or parsed.
fn read_note(path: &std::path::Path) -> Result<Option<Note>, ()> {
    match std::fs::read_to_string(path) {
        Ok(text) => serde_json::from_str::<Note>(&text).map(Some).map_err(|_| ()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(()),
    }
}

/// The same scan on a folder of our choosing (the tests use a temp one).
pub fn index_notes_at(store: &mut Store, folder: &std::path::Path, now: i64) -> rusqlite::Result<()> {
    let scan = scan_notes(folder);
    if !scan.complete {
        // The folder is not readable (a locked drive, a permission problem):
        // saying "no notes" here would wipe the index over a read error.
        crate::log::line("memory: Notes folder unreadable; the notes were left as indexed");
        return Ok(());
    }
    for note in &scan.notes {
        store_note(store, note, now)?;
    }
    // Only a note folder that is really gone takes its documents with it.
    let gone: Vec<String> = store
        .source_ids("notes")?
        .into_iter()
        .filter(|id| !scan.keep.contains(id))
        .collect();
    for id in gone {
        store.remove("notes", &id)?;
    }
    store.mark_indexed(now)?;
    Ok(())
}

/// One note changed (saved, renamed, summarized) or was deleted. Indexing one
/// note keeps the live transcript's writes from rescanning the whole folder.
pub fn index_note_at(store: &mut Store, folder: &std::path::Path, id: &str, now: i64) -> rusqlite::Result<()> {
    let dir = folder.join(id);
    match read_note(&dir.join("note.json")) {
        Ok(Some(note)) => {
            store_note(store, &note, now)?;
            store.mark_indexed(now)?;
        }
        // The file is gone and so is its folder: the note was deleted.
        Ok(None) if !dir.exists() => store.remove("notes", id)?,
        // Missing or unreadable while the folder stands: keep what is indexed.
        Ok(None) | Err(_) => {}
    }
    Ok(())
}

/// Writes one note's chunks and drops the chunks this version no longer has.
fn store_note(store: &mut Store, note: &Note, now: i64) -> rusqlite::Result<()> {
    let chunks = note_body(note);
    let mut wanted: HashSet<String> = HashSet::new();
    for (i, text) in chunks.iter().enumerate() {
        let id = doc_id("notes", &note.id, i);
        let doc = MemoryDoc {
            source: "notes".into(),
            source_id: note.id.clone(),
            title: note.title.clone(),
            body: text.clone(),
            at: note.start as i64,
            meta: json!({
                "app": note.app,
                "status": serde_json::to_value(note.status).unwrap_or(json!("ready")),
                "chunk": i,
                "chunks": chunks.len(),
            }),
        };
        wanted.insert(id.clone());
        store.put(&doc, &id, now)?;
    }
    let stale: Vec<String> = store
        .ids_for_source_id("notes", &note.id)?
        .into_iter()
        .filter(|id| !wanted.contains(id))
        .collect();
    store.delete_ids(&stale)
}

/// A note as the text the index holds: summary, key points, to-dos and the
/// transcript, in that order, then split into chunks.
pub fn note_body(note: &Note) -> Vec<String> {
    let mut text = String::new();
    if let Some(summary) = note.summary.as_deref().filter(|s| !s.is_empty()) {
        text.push_str(summary.trim());
        text.push_str("\n\n");
    }
    if !note.key_points.is_empty() {
        for point in &note.key_points {
            text.push_str("- ");
            text.push_str(point.trim());
            text.push('\n');
        }
        text.push('\n');
    }
    if !note.todos.is_empty() {
        for todo in &note.todos {
            text.push_str(if todo.done { "- [x] " } else { "- [ ] " });
            text.push_str(todo.text.trim());
            let extra: Vec<&str> = [todo.owner.as_deref(), todo.due.as_deref()]
                .into_iter()
                .flatten()
                .filter(|s| !s.is_empty())
                .collect();
            if !extra.is_empty() {
                text.push_str(&format!(" ({})", extra.join(", ")));
            }
            text.push('\n');
        }
        text.push('\n');
    }
    for line in &note.lines {
        let name = note
            .speakers
            .iter()
            .find(|s| s.id == line.speaker)
            .map(|s| s.name.as_str())
            .unwrap_or(&line.speaker);
        text.push_str(name);
        text.push_str(": ");
        text.push_str(line.text.trim());
        text.push('\n');
    }
    let body = text.trim();
    if body.is_empty() {
        // A recording still being written has a title worth finding.
        vec![note.title.clone()]
    } else {
        chunks(body)
    }
}

/// `text` cut into CHUNK-sized pieces, each starting OVERLAP characters before
/// the last one ended. Everything is counted in characters, never bytes: a
/// Japanese or Chinese transcript chunks the same size as an English one.
pub fn chunks(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= CHUNK {
        return vec![text.to_string()];
    }
    let mut out = Vec::new();
    let mut start = 0usize;
    while start < chars.len() {
        let end = (start + CHUNK).min(chars.len());
        out.push(chars[start..end].iter().collect());
        if end == chars.len() {
            break;
        }
        start = end - OVERLAP;
    }
    out
}

/// One Outlook message, as Miku's card already saw it. The body only carries
/// what the list carries: subject, sender, account, date.
pub fn mail_doc(message: &crate::mail::outlook::Message) -> MemoryDoc {
    let sender = if message.sender_name.trim().is_empty() {
        message.address.clone()
    } else {
        message.sender_name.clone()
    };
    let mut body = String::new();
    body.push_str(&format!("From: {sender}"));
    if !message.address.trim().is_empty() && !sender.eq_ignore_ascii_case(&message.address) {
        body.push_str(&format!(" <{}>", message.address));
    }
    body.push('\n');
    if !message.account.trim().is_empty() {
        body.push_str(&format!("Account: {}\n", message.account));
    }
    if !message.local.trim().is_empty() {
        body.push_str(&format!("Date: {}\n", message.local));
    }
    if !message.subject.trim().is_empty() {
        body.push_str(&format!("Subject: {}\n", message.subject));
    }
    MemoryDoc {
        source: "mail".into(),
        source_id: message.id(),
        title: if message.subject.trim().is_empty() { sender.clone() } else { message.subject.clone() },
        body: body.trim_end().to_string(),
        at: message.date,
        meta: json!({
            "sender": sender,
            "account": message.account,
            "unread": message.unread,
            "headerOnly": true,
        }),
    }
}

/// The same message once Miku has read its text (the automatic sorting, the
/// chat's Mail switch, or the message opened): the preview joins the body.
pub fn mail_detail_doc(message: &crate::mail::outlook::Message, text: &str) -> MemoryDoc {
    let mut doc = mail_doc(message);
    let text = text.trim();
    if !text.is_empty() {
        doc.body.push_str("\n\n");
        doc.body.push_str(&super::search::shorten(text, PREVIEW));
        doc.meta = json!({
            "sender": doc.meta["sender"],
            "account": message.account,
            "unread": message.unread,
            "headerOnly": false,
        });
    }
    doc
}

/// Gmail's envelope headers only — never a body. The source id is the IMAP UID,
/// which only grows, so a look every minute adds each arrival once.
pub fn gmail_doc(message: &crate::gmail::GmailMail) -> MemoryDoc {
    let from = message.from.trim();
    let subject = message.subject.trim();
    let title = if subject.is_empty() { from } else { subject };
    let mut body = String::new();
    if !from.is_empty() {
        body.push_str(&format!("From: {from}\n"));
    }
    if !subject.is_empty() {
        body.push_str(&format!("Subject: {subject}\n"));
    }
    MemoryDoc {
        source: "gmail".into(),
        source_id: message.uid.to_string(),
        title: title.to_string(),
        body: body.trim_end().to_string(),
        at: message.at,
        meta: json!({ "from": from, "headerOnly": true }),
    }
}

impl Store {
    /// Brings the mail source in step with what the pill last read, without
    /// losing previews already read.
    pub fn index_mail(&mut self, messages: &[crate::mail::outlook::Message], now: i64) -> rusqlite::Result<()> {
        for message in messages {
            let doc = mail_doc(message);
            debug_assert!(is_source(&doc.source));
            self.put_if_absent(&doc, &doc_id("mail", &doc.source_id, 0), now)?;
        }
        self.mark_indexed(now)
    }

    /// A message whose text Miku just read: the preview is indexed now.
    pub fn index_mail_text(&mut self, message: &crate::mail::outlook::Message, text: &str, now: i64) -> rusqlite::Result<()> {
        let doc = mail_detail_doc(message, text);
        self.put(&doc, &doc_id("mail", &doc.source_id, 0), now)?;
        self.mark_indexed(now)
    }

    /// Gmail's newest headers, as the last look saw them.
    pub fn index_gmail(&mut self, messages: &[crate::gmail::GmailMail], now: i64) -> rusqlite::Result<()> {
        for message in messages {
            let doc = gmail_doc(message);
            self.put_if_absent(&doc, &doc_id("gmail", &doc.source_id, 0), now)?;
        }
        self.mark_indexed(now)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn allowed() -> Vec<String> {
        crate::memory::store::SOURCES.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn a_short_note_is_one_chunk_and_a_long_one_overlaps() {
        assert_eq!(chunks("pendek"), vec!["pendek".to_string()]);
        let long = "kata ".repeat(400); // 2000 characters
        let pieces = chunks(&long);
        assert!(pieces.len() > 1);
        for piece in &pieces {
            assert!(piece.chars().count() <= CHUNK);
        }
        // The second chunk starts 200 characters before the first ended.
        let first_len = pieces[0].chars().count();
        let second: String = pieces[1].chars().collect();
        let tail: String = pieces[0].chars().skip(first_len - OVERLAP).collect();
        assert!(second.starts_with(&tail));
    }

    #[test]
    fn chunking_counts_characters_even_for_cjk() {
        let text = "漢".repeat(1300);
        let pieces = chunks(&text);
        assert_eq!(pieces.len(), 2);
        // 1200 characters is 3600 bytes in UTF-8: counting bytes here would
        // have made each chunk a third as long.
        assert_eq!(pieces[0].chars().count(), CHUNK);
        assert_eq!(pieces[1].chars().count(), 1300 - CHUNK + OVERLAP);
        for piece in &pieces {
            assert!(piece.is_char_boundary(piece.len()));
            assert!(piece.chars().count() <= CHUNK);
        }
    }

    #[test]
    fn a_restart_does_not_duplicate_and_a_changed_or_deleted_note_follows() {
        let dir = std::env::temp_dir().join(format!("miku-memory-notes-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("n1")).unwrap();
        let path = dir.join("n1").join("note.json");
        let write = |summary: &str| {
            let note = serde_json::json!({
                "id": "n1",
                "title": "Rapat desain",
                "start": 1_700_000_000_000_i64,
                "status": "ready",
                "summary": summary,
                "speakers": [],
                "lines": [],
                "todos": [],
                "keyPoints": [],
                "startLocal": "2026-05-03 09:00",
            });
            std::fs::write(&path, serde_json::to_vec(&note).unwrap()).unwrap();
        };
        write("Kita memilih warna biru.");
        let db = dir.join("memory.db");
        let mut store = Store::open(&db).unwrap();
        index_notes_at(&mut store, &dir, 10).unwrap();
        assert_eq!(store.stats().unwrap().total, 1);
        // A second scan of the same files (a restart) adds no duplicate.
        index_notes_at(&mut store, &dir, 11).unwrap();
        assert_eq!(store.stats().unwrap().total, 1);

        // The note changed: the old words go, the new ones are found.
        write("Sekarang warna hijau.");
        index_notes_at(&mut store, &dir, 12).unwrap();
        assert_eq!(store.stats().unwrap().total, 1);
        assert!(store.search(&crate::memory::search::match_expr("biru").unwrap(), None, &allowed(), 10, 13).unwrap().is_empty());
        assert_eq!(store.search(&crate::memory::search::match_expr("hijau").unwrap(), None, &allowed(), 10, 13).unwrap().len(), 1);

        // A note.json that cannot be parsed is a read error, not a deletion.
        std::fs::write(&path, b"{ not json").unwrap();
        index_notes_at(&mut store, &dir, 14).unwrap();
        assert_eq!(store.stats().unwrap().total, 1, "the unreadable note keeps its documents");
        assert_eq!(store.search(&crate::memory::search::match_expr("hijau").unwrap(), None, &allowed(), 10, 14).unwrap().len(), 1);

        // Deleting the folder is a deletion: gone from the index.
        std::fs::remove_dir_all(dir.join("n1")).unwrap();
        index_notes_at(&mut store, &dir, 15).unwrap();
        assert_eq!(store.stats().unwrap().total, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn one_note_follows_its_save_rename_and_delete_without_a_restart() {
        let dir = std::env::temp_dir().join(format!("miku-memory-note-one-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("n1")).unwrap();
        let path = dir.join("n1").join("note.json");
        let write = |title: &str, summary: &str| {
            let note = serde_json::json!({
                "id": "n1",
                "title": title,
                "start": 1_700_000_000_000_i64,
                "status": "ready",
                "summary": summary,
                "speakers": [], "lines": [], "todos": [], "keyPoints": [],
                "startLocal": "2026-05-03 09:00",
            });
            std::fs::write(&path, serde_json::to_vec(&note).unwrap()).unwrap();
        };
        let db = dir.join("memory.db");
        let mut store = Store::open(&db).unwrap();
        write("Rapat pertama", "Warna biru dipilih.");
        index_note_at(&mut store, &dir, "n1", 10).unwrap();
        assert_eq!(store.search(&crate::memory::search::match_expr("biru").unwrap(), None, &allowed(), 10, 11).unwrap().len(), 1);

        // Renamed and summarized: the same document, its new words.
        write("Rapat kedua", "Sekarang hijau dipilih.");
        index_note_at(&mut store, &dir, "n1", 12).unwrap();
        let hijau = store.search(&crate::memory::search::match_expr("hijau").unwrap(), None, &allowed(), 10, 13).unwrap();
        assert_eq!(hijau[0].title, "Rapat kedua");
        assert!(store.search(&crate::memory::search::match_expr("biru").unwrap(), None, &allowed(), 10, 13).unwrap().is_empty());

        // Deleted: the one-note path removes it too.
        std::fs::remove_dir_all(dir.join("n1")).unwrap();
        index_note_at(&mut store, &dir, "n1", 14).unwrap();
        assert_eq!(store.stats().unwrap().total, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_clear_keeps_old_notes_out_until_a_rebuild() {
        let dir = std::env::temp_dir().join(format!("miku-memory-note-clear-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("n1")).unwrap();
        let note = serde_json::json!({
            "id": "n1", "title": "Lama", "start": 1_000_i64, "status": "ready",
            "summary": "kata lama", "speakers": [], "lines": [], "todos": [], "keyPoints": [],
            "startLocal": "1970-01-01 00:00",
        });
        std::fs::write(dir.join("n1").join("note.json"), serde_json::to_vec(&note).unwrap()).unwrap();
        let mut store = Store::open(&dir.join("memory.db")).unwrap();
        index_notes_at(&mut store, &dir, 10).unwrap();
        assert_eq!(store.stats().unwrap().total, 1);

        store.clear_user(None, 1_001).unwrap();
        index_notes_at(&mut store, &dir, 11).unwrap();
        assert_eq!(store.stats().unwrap().total, 0, "the cleared note is not re-added");

        // A build the user asked for brings it back.
        store.clear_barriers().unwrap();
        index_notes_at(&mut store, &dir, 12).unwrap();
        assert_eq!(store.stats().unwrap().total, 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_clear_keeps_old_mail_and_gmail_out_and_new_arrivals_come_in() {
        let dir = std::env::temp_dir().join(format!("miku-memory-poll-barrier-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let mut store = Store::open(&dir.join("memory.db")).unwrap();
        let mail = |entry: &str, date: i64| crate::mail::outlook::Message {
            entry_id: entry.into(),
            store_id: "S".into(),
            account: "me@example.com".into(),
            sender_name: "Rin".into(),
            address: "rin@example.co.jp".into(),
            subject: format!("Rapat {entry}"),
            date,
            unread: false,
            flagged: false,
            local: "2026-05-03 09:00".into(),
        };
        let gmail = |uid: u32, at: i64| crate::gmail::GmailMail {
            from: "Rin <rin@example.co.jp>".into(),
            subject: format!("Gmail {uid}"),
            uid,
            at,
        };
        // A Clear at 200: everything dated then or before stays out.
        store.clear_user(None, 200).unwrap();
        store.index_mail(&[mail("old", 100), mail("new", 201)], 210).unwrap();
        store.index_gmail(&[gmail(1, 100), gmail(2, 201)], 210).unwrap();
        assert_eq!(store.stats().unwrap().total, 2);
        let hits = store.search(&crate::memory::search::match_expr("Rapat").unwrap(), Some("mail"), &allowed(), 10, 211).unwrap();
        assert_eq!(hits[0].source_id, "S/new");
        let gmails = store.search(&crate::memory::search::match_expr("Gmail").unwrap(), Some("gmail"), &allowed(), 10, 211).unwrap();
        assert_eq!(gmails[0].source_id, "2");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_gmail_document_is_headers_only() {
        let mail = crate::gmail::GmailMail {
            from: "Rin <rin@example.co.jp>".into(),
            subject: "Rapat desain".into(),
            uid: 42,
            at: 1_700_000_000_000,
        };
        let doc = gmail_doc(&mail);
        assert_eq!(doc.source, "gmail");
        assert_eq!(doc.source_id, "42");
        assert_eq!(doc.title, "Rapat desain");
        assert!(doc.body.contains("From: Rin"));
        assert!(doc.body.contains("Subject: Rapat desain"));
        assert_eq!(doc.meta["headerOnly"], json!(true));
        assert!(!doc.meta.to_string().to_lowercase().contains("body"));
    }

    #[test]
    fn a_mail_body_never_invents_what_the_list_did_not_read() {
        let message = crate::mail::outlook::Message {
            entry_id: "E1".into(),
            store_id: "S1".into(),
            account: "me@example.com".into(),
            sender_name: "Rin".into(),
            address: "rin@example.co.jp".into(),
            subject: "Rapat desain".into(),
            date: 1_700_000_000_000,
            unread: true,
            flagged: false,
            local: "2026-05-03 09:00".into(),
        };
        let doc = mail_doc(&message);
        assert_eq!(doc.source_id, "S1/E1");
        assert!(doc.body.contains("From: Rin <rin@example.co.jp>"));
        assert!(!doc.body.to_lowercase().contains("preview"));
        assert_eq!(doc.meta["headerOnly"], json!(true));
        // A preview is added only when Miku really read the text.
        let with = mail_detail_doc(&message, "Halo, tolong cek logo.");
        assert!(with.body.contains("Halo, tolong cek logo."));
        assert_eq!(with.meta["headerOnly"], json!(false));
    }
}
