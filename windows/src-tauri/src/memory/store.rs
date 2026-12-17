// Memory's own store: one SQLite file at settings::local_dir()/memory.db, with
// FTS5 over the documents Miku has already read (notes, the calendar, notices,
// mail, Gmail's headers, the agents' turns).
//
// One connection lives in Memory (mod.rs) and is reused: opening it per query
// cost more than the query. WAL keeps a search from waiting on a write.
// Nothing here is Windows-only: the same file and the same SQL run on Linux.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use rusqlite::types::Value as SqlValue;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Bumped when the schema below changes in a way an existing file must follow.
pub const SCHEMA_VERSION: i64 = 3;

/// The sources Miku indexes. Frontend-owned ones arrive through
/// memory_replace_source; Rust reads notes, mail and Gmail itself.
/// "remembered" is the one source the user writes through Miku ("ingat ini");
/// no indexer owns it, so it arrives through Store::remember.
pub const SOURCES: [&str; 8] = ["notes", "calendar", "gcal", "notices", "mail", "gmail", "agent", "remembered"];

pub fn is_source(source: &str) -> bool {
    SOURCES.contains(&source)
}

/// One document handed to the index (a whole note, a mail, one agent turn).
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryDoc {
    pub source: String,
    pub source_id: String,
    pub title: String,
    pub body: String,
    pub at: i64,
    #[serde(default = "empty_meta")]
    pub meta: Value,
}

fn empty_meta() -> Value {
    Value::Object(Default::default())
}

/// One result, as the command bar draws it. `snippet` carries [[ and ]]
/// around the matched words: the page renders them, the DB never writes HTML.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryHit {
    pub id: String,
    pub source: String,
    pub source_id: String,
    pub title: String,
    pub snippet: String,
    pub at: i64,
    pub meta: Value,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceCount {
    pub source: String,
    pub count: i64,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryStats {
    pub total: i64,
    pub bytes: u64,
    pub last_index: i64,
    pub sources: Vec<SourceCount>,
}

/// One document as the journal timeline draws it: the body comes along
/// (bounded) because a day's page shows what was said, not only where.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JournalDoc {
    pub id: String,
    pub source: String,
    pub source_id: String,
    pub title: String,
    pub body: String,
    pub at: i64,
    pub meta: Value,
}

/// How much of the semantic index is built for the current model.
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VectorStats {
    pub indexed: i64,
    pub total: i64,
}

pub struct Store {
    conn: Connection,
    path: PathBuf,
    /// When retention last ran, on the same clock as `at` (Unix ms).
    last_retention: i64,
}

const RETENTION_EVERY_MS: i64 = 60 * 60 * 1000;
const KEEP_MAIL_MS: i64 = 90 * 24 * 60 * 60 * 1000;
const KEEP_CALENDAR_MS: i64 = 365 * 24 * 60 * 60 * 1000;
const KEEP_NOTICES: i64 = 100;

impl Store {
    pub fn open(path: &Path) -> rusqlite::Result<Store> {
        if let Some(dir) = path.parent() {
            // 0700 on Linux, the same promise as the Notes folder: the index
            // is only OURS.
            let _ = crate::platform::ensure_private_dir(dir);
        }
        let conn = Connection::open(path)?;
        // WAL: a search waits for no write, and a crash leaves the index whole.
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.busy_timeout(Duration::from_secs(5))?;
        let store = Store { conn, path: path.to_path_buf(), last_retention: 0 };
        store.schema()?;
        Ok(store)
    }

    fn schema(&self) -> rusqlite::Result<()> {
        // Proves FTS5 is really there before anything else counts on it.
        self.conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS docs (
              id TEXT PRIMARY KEY,
              source TEXT NOT NULL,
              source_id TEXT NOT NULL,
              title TEXT NOT NULL,
              body TEXT NOT NULL,
              at INTEGER NOT NULL,
              meta TEXT NOT NULL DEFAULT '{}',
              hash TEXT NOT NULL,
              updated_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS docs_source ON docs(source);
            CREATE INDEX IF NOT EXISTS docs_source_id ON docs(source, source_id);

            CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
              title, body,
              content='docs',
              content_rowid='rowid',
              tokenize='unicode61 remove_diacritics 2'
            );

            CREATE TRIGGER IF NOT EXISTS docs_ai AFTER INSERT ON docs BEGIN
              INSERT INTO docs_fts(rowid, title, body) VALUES (new.rowid, new.title, new.body);
            END;
            CREATE TRIGGER IF NOT EXISTS docs_ad AFTER DELETE ON docs BEGIN
              INSERT INTO docs_fts(docs_fts, rowid, title, body) VALUES ('delete', old.rowid, old.title, old.body);
            END;
            CREATE TRIGGER IF NOT EXISTS docs_au AFTER UPDATE ON docs BEGIN
              INSERT INTO docs_fts(docs_fts, rowid, title, body) VALUES ('delete', old.rowid, old.title, old.body);
              INSERT INTO docs_fts(rowid, title, body) VALUES (new.rowid, new.title, new.body);
            END;

            CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

            -- What a Clear deleted, by document id and the hash it had: the
            -- same text does not come back from a poll, a push or a restart,
            -- even when its own date is in the future (a calendar event).
            -- A changed document has a new hash and is new content; Rebuild
            -- drops these rows.
            CREATE TABLE IF NOT EXISTS cleared_docs (
              id TEXT PRIMARY KEY,
              source TEXT NOT NULL,
              hash TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS cleared_docs_source ON cleared_docs(source);

            -- One embedding per document, little-endian f32: the semantic side
            -- of search. A vector belongs to the model that made it; another
            -- model's rows are ignored (and overwritten as they are rebuilt).
            CREATE TABLE IF NOT EXISTS doc_vec (
              id TEXT PRIMARY KEY,
              model TEXT NOT NULL,
              dim INTEGER NOT NULL,
              vec BLOB NOT NULL
            );
            CREATE INDEX IF NOT EXISTS doc_vec_model ON doc_vec(model);

            -- A vector only means something while the text it was made from
            -- stands. An edited document drops its vector (Index embeds it
            -- again with the new text); a deleted one takes its vector along,
            -- so a later document reusing the id cannot inherit a stale one.
            CREATE TRIGGER IF NOT EXISTS doc_vec_au AFTER UPDATE ON docs BEGIN
              DELETE FROM doc_vec WHERE id = new.id;
            END;
            CREATE TRIGGER IF NOT EXISTS doc_vec_ad AFTER DELETE ON docs BEGIN
              DELETE FROM doc_vec WHERE id = old.id;
            END;
            "#,
        )?;
        // Databases from before the triggers above may hold vectors whose
        // document is long gone.
        self.conn.execute("DELETE FROM doc_vec WHERE id NOT IN (SELECT id FROM docs)", [])?;
        let version: Option<String> = self
            .conn
            .query_row("SELECT value FROM meta WHERE key = 'schema_version'", [], |r| r.get(0))
            .optional()?;
        if version.as_deref() != Some(SCHEMA_VERSION.to_string().as_str()) {
            self.conn.execute(
                "INSERT INTO meta(key, value) VALUES ('schema_version', ?1)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![SCHEMA_VERSION.to_string()],
            )?;
        }
        Ok(())
    }

    /// Inserts or updates one document. False when its text is unchanged: a
    /// reindex after a restart rewrites nothing. A document dated at or before
    /// a Clear of its source stays out: polling cannot undo the Clear.
    pub fn put(&mut self, doc: &MemoryDoc, id: &str, now: i64) -> rusqlite::Result<bool> {
        if doc.at <= self.barrier(&doc.source)? {
            return Ok(false);
        }
        self.put_unchecked(doc, id, now)
    }

    fn put_unchecked(&mut self, doc: &MemoryDoc, id: &str, now: i64) -> rusqlite::Result<bool> {
        let meta = doc.meta.to_string();
        let hash = document_hash(doc);
        // The same text the user's Clear removed stays out, whatever date it
        // carries. New or edited content has another hash and comes in.
        if self.tombstoned(id, &hash)? {
            return Ok(false);
        }
        let changed = self.conn.execute(
            "INSERT INTO docs (id, source, source_id, title, body, at, meta, hash, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(id) DO UPDATE SET
               title = excluded.title, body = excluded.body, at = excluded.at,
               meta = excluded.meta, hash = excluded.hash, updated_at = excluded.updated_at
             WHERE docs.hash <> excluded.hash",
            params![id, doc.source, doc.source_id, doc.title, doc.body, doc.at, meta, hash, now],
        )?;
        Ok(changed > 0)
    }

    /// Inserts a document only when it is new. Mail and Gmail are looked at
    /// again every minute with their headers alone: a document that already
    /// holds the message's preview keeps it.
    pub fn put_if_absent(&mut self, doc: &MemoryDoc, id: &str, now: i64) -> rusqlite::Result<bool> {
        if doc.at <= self.barrier(&doc.source)? {
            return Ok(false);
        }
        let meta = doc.meta.to_string();
        let hash = document_hash(doc);
        if self.tombstoned(id, &hash)? {
            return Ok(false);
        }
        let changed = self.conn.execute(
            "INSERT INTO docs (id, source, source_id, title, body, at, meta, hash, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(id) DO NOTHING",
            params![id, doc.source, doc.source_id, doc.title, doc.body, doc.at, meta, hash, now],
        )?;
        Ok(changed > 0)
    }

    /// The distinct source_ids already indexed under `source`.
    pub fn source_ids(&self, source: &str) -> rusqlite::Result<HashSet<String>> {
        let mut stmt = self.conn.prepare("SELECT DISTINCT source_id FROM docs WHERE source = ?1")?;
        let rows = stmt.query_map([source], |r| r.get::<_, String>(0))?;
        Ok(rows.collect::<rusqlite::Result<HashSet<_>>>()?)
    }

    /// The ids of one document's chunks (its `#n` parts included).
    pub fn ids_for_source_id(&self, source: &str, source_id: &str) -> rusqlite::Result<HashSet<String>> {
        let mut stmt = self
            .conn
            .prepare("SELECT id FROM docs WHERE source = ?1 AND source_id = ?2")?;
        let rows = stmt.query_map(params![source, source_id], |r| r.get::<_, String>(0))?;
        Ok(rows.collect::<rusqlite::Result<HashSet<_>>>()?)
    }

    pub fn delete_ids(&mut self, ids: &[String]) -> rusqlite::Result<()> {
        let tx = self.conn.transaction()?;
        for id in ids {
            tx.execute("DELETE FROM docs WHERE id = ?1", [id])?;
        }
        tx.commit()
    }

    pub fn remove(&mut self, source: &str, source_id: &str) -> rusqlite::Result<()> {
        self.conn.execute(
            "DELETE FROM docs WHERE source = ?1 AND source_id = ?2",
            params![source, source_id],
        )?;
        Ok(())
    }

    /// One source is replaced as a whole: the frontend's calendar, notices and
    /// Google events arrive this way, and the swap cannot half-happen. A Clear
    /// leaves its barrier in force, so the same old events cannot come back.
    pub fn replace_source(&mut self, source: &str, docs: &[MemoryDoc], now: i64) -> rusqlite::Result<()> {
        let barrier = self.barrier(source)?;
        // Read before the transaction takes the connection: the ids the user's
        // Clear removed, with the text each had.
        let cleared = self.cleared_docs(source)?;
        let tx = self.conn.transaction()?;
        tx.execute("DELETE FROM docs WHERE source = ?1", [source])?;
        for doc in docs.iter().filter(|doc| doc.at > barrier) {
            let id = doc_id(source, &doc.source_id, 0);
            if cleared.get(&id).is_some_and(|hash| *hash == document_hash(doc)) {
                continue;
            }
            put_with(&tx, doc, &id, now)?;
        }
        tx.commit()?;
        self.mark_indexed(now)?;
        Ok(())
    }

    /// The user's Clear: the source's documents go, and a barrier remembers
    /// when, so an incremental indexer cannot re-add what existed then.
    /// `None` clears everything and sets the global barrier.
    pub fn clear_user(&mut self, source: Option<&str>, now: i64) -> rusqlite::Result<()> {
        match source {
            Some(s) => {
                // Remember what went, text and all: an indexer that sees the
                // same document again cannot undo this Clear, even if the
                // document's own date lies after the barrier.
                self.conn.execute(
                    "INSERT OR IGNORE INTO cleared_docs(id, source, hash)
                     SELECT id, source, hash FROM docs WHERE source = ?1",
                    [s],
                )?;
                self.conn.execute("DELETE FROM docs WHERE source = ?1", [s])?;
                self.set_meta(&format!("cleared_at:{s}"), now)?;
            }
            None => {
                self.conn.execute(
                    "INSERT OR IGNORE INTO cleared_docs(id, source, hash) SELECT id, source, hash FROM docs",
                    [],
                )?;
                self.conn.execute("DELETE FROM docs", [])?;
                // Both the FTS shadow and the tombstones stop the same text
                // from coming back; vacuum keeps the file from staying the
                // size of everything ever kept.
                let _ = self.conn.execute_batch("INSERT INTO docs_fts(docs_fts) VALUES ('optimize'); VACUUM;");
                self.set_meta("cleared_at", now)?;
            }
        }
        Ok(())
    }

    /// A rebuild is the user asking for everything back: the Clear barriers
    /// and every tombstone go with it.
    pub fn clear_barriers(&mut self) -> rusqlite::Result<()> {
        self.conn.execute("DELETE FROM meta WHERE key = 'cleared_at' OR key LIKE 'cleared_at:%'", [])?;
        self.conn.execute("DELETE FROM cleared_docs", [])?;
        Ok(())
    }

    /// Whether this exact text sits under a document id a Clear removed.
    fn tombstoned(&self, id: &str, hash: &str) -> rusqlite::Result<bool> {
        let seen: Option<String> = self
            .conn
            .query_row("SELECT hash FROM cleared_docs WHERE id = ?1", [id], |r| r.get(0))
            .optional()?;
        Ok(seen.as_deref() == Some(hash))
    }

    /// The tombstones of one source: document id → the hash it had.
    fn cleared_docs(&self, source: &str) -> rusqlite::Result<BTreeMap<String, String>> {
        let mut stmt = self.conn.prepare("SELECT id, hash FROM cleared_docs WHERE source = ?1")?;
        let rows = stmt.query_map([source], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        let mut map = BTreeMap::new();
        for row in rows {
            let (id, hash) = row?;
            map.insert(id, hash);
        }
        Ok(map)
    }

    fn meta_value(&self, key: &str) -> rusqlite::Result<Option<String>> {
        self.conn
            .query_row("SELECT value FROM meta WHERE key = ?1", [key], |r| r.get(0))
            .optional()
    }

    fn set_meta(&self, key: &str, value: i64) -> rusqlite::Result<()> {
        self.conn.execute(
            "INSERT INTO meta(key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value.to_string()],
        )?;
        Ok(())
    }

    /// Documents at or before this time are the ones a Clear removed. The
    /// global Clear wins over a single-source one, so the later one is what
    /// counts.
    pub fn barrier(&self, source: &str) -> rusqlite::Result<i64> {
        let global = self
            .meta_value("cleared_at")?
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(0);
        let own = self
            .meta_value(&format!("cleared_at:{source}"))?
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(0);
        Ok(global.max(own))
    }

    pub fn mark_indexed(&mut self, now: i64) -> rusqlite::Result<()> {
        self.conn.execute(
            "INSERT INTO meta(key, value) VALUES ('last_index', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![now.to_string()],
        )?;
        Ok(())
    }

    pub fn stats(&self) -> rusqlite::Result<MemoryStats> {
        let mut by_source = BTreeMap::<String, i64>::new();
        {
            let mut stmt = self
                .conn
                .prepare("SELECT source, COUNT(*) FROM docs GROUP BY source ORDER BY source")?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
            for row in rows {
                let (source, count) = row?;
                by_source.insert(source, count);
            }
        }
        let last_index = self
            .conn
            .query_row("SELECT value FROM meta WHERE key = 'last_index'", [], |r| r.get::<_, String>(0))
            .optional()?
            .and_then(|v| v.parse().ok())
            .unwrap_or(0);
        let total = by_source.values().sum();
        Ok(MemoryStats {
            total,
            bytes: self.file_bytes(),
            last_index,
            sources: by_source
                .into_iter()
                .map(|(source, count)| SourceCount { source, count })
                .collect(),
        })
    }

    /// The file, its WAL and its shared-memory sidecar: what the Settings card
    /// reports as "on this computer".
    fn file_bytes(&self) -> u64 {
        let size = |p: PathBuf| std::fs::metadata(p).map(|m| m.len()).unwrap_or(0);
        let mut total = size(self.path.clone());
        for suffix in ["-wal", "-shm"] {
            let mut p = self.path.clone().into_os_string();
            p.push(suffix);
            total += size(PathBuf::from(p));
        }
        total
    }

    /// Drops what the retention rules no longer keep. Notes are forever;
    /// calendar and Google events a year; mail, Gmail and agent turns 90 days;
    /// the newest 100 notices. Runs at most once an hour.
    pub fn maybe_retention(&mut self, now: i64) -> rusqlite::Result<()> {
        if now - self.last_retention < RETENTION_EVERY_MS {
            return Ok(());
        }
        self.last_retention = now;
        let tx = self.conn.transaction()?;
        tx.execute(
            "DELETE FROM docs WHERE source IN ('mail', 'gmail', 'agent') AND at < ?1",
            [now - KEEP_MAIL_MS],
        )?;
        tx.execute(
            "DELETE FROM docs WHERE source IN ('calendar', 'gcal') AND at < ?1",
            [now - KEEP_CALENDAR_MS],
        )?;
        tx.execute(
            "DELETE FROM docs WHERE source = 'notices' AND id NOT IN (
               SELECT id FROM docs WHERE source = 'notices' ORDER BY at DESC, rowid DESC LIMIT ?1
             )",
            [KEEP_NOTICES],
        )?;
        tx.commit()
    }

    /// FTS5 search. `match_expr` is already sanitised (search.rs): raw input
    /// never reaches MATCH. `allowed` is the set of sources the user still has
    /// on; a result from a switched-off source never comes back. Candidates
    /// are re-ranked with a normalised relevance (0 best, 1 worst) and a small
    /// recency nudge, then deduplicated per source_id, so two chunks of one
    /// note are one hit.
    pub fn search(
        &self,
        match_expr: &str,
        source: Option<&str>,
        allowed: &[String],
        limit: usize,
        now: i64,
    ) -> rusqlite::Result<Vec<MemoryHit>> {
        if allowed.is_empty() {
            return Ok(Vec::new());
        }
        let candidates = limit.saturating_mul(4).clamp(1, 400);
        let mut sql = String::from(
            "SELECT d.id, d.source, d.source_id, d.title,
                    snippet(docs_fts, 1, '[[', ']]', '…', 24),
                    d.at, d.meta, bm25(docs_fts), substr(d.body, 1, 240)
             FROM docs_fts JOIN docs d ON d.rowid = docs_fts.rowid
             WHERE docs_fts MATCH ?1 AND (?2 IS NULL OR d.source = ?2)",
        );
        let mut values: Vec<SqlValue> = vec![
            SqlValue::Text(match_expr.to_string()),
            source.map(|s| SqlValue::Text(s.to_string())).unwrap_or(SqlValue::Null),
        ];
        // The seven sources are known; only a subset switched off needs a list.
        if allowed.len() < SOURCES.len() {
            sql.push_str(" AND d.source IN (");
            for i in 0..allowed.len() {
                if i > 0 {
                    sql.push(',');
                }
                sql.push('?');
            }
            sql.push(')');
            values.extend(allowed.iter().map(|s| SqlValue::Text(s.clone())));
        }
        sql.push_str(" ORDER BY bm25(docs_fts) LIMIT ?");
        values.push(SqlValue::Integer(candidates as i64));

        let mut stmt = self.conn.prepare(&sql)?;
        let rows: Vec<(String, String, String, String, String, i64, String, f64, String)> = stmt
            .query_map(params_from_iter(values), |r| {
                Ok((
                    r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?,
                    r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?,
                ))
            })?
            .collect::<rusqlite::Result<_>>()?;

        // bm25 is negative and tiny; comparing it to a fixed recency bonus made
        // the bonus decide everything. Normalise across the candidates instead.
        let (mut best_bm25, mut worst_bm25) = (f64::INFINITY, f64::NEG_INFINITY);
        for row in &rows {
            let score = row.7;
            if score < best_bm25 {
                best_bm25 = score;
            }
            if score > worst_bm25 {
                worst_bm25 = score;
            }
        }
        let span = worst_bm25 - best_bm25;
        let mut best: BTreeMap<String, (f64, MemoryHit)> = BTreeMap::new();
        for (id, source, source_id, title, snip, at, meta, bm25, body_start) in rows {
            // A lower bm25 is better: the best candidate becomes 0, the worst 1.
            let relevance = if span > 1e-12 { (bm25 - best_bm25) / span } else { 0.0 };
            let age_days = ((now - at).max(0) as f64) / 86_400_000.0;
            let recency = 1.0 - (age_days / 365.0).min(1.0);
            // At most a 0.2 nudge out of 1.0: a clearly more relevant older
            // document still wins.
            let score = relevance - 0.2 * recency;
            let snippet = if snip.trim().is_empty() { body_start } else { snip };
            let key = format!("{source}\u{1}{source_id}");
            match best.get(&key) {
                Some((seen, _)) if *seen <= score => {}
                _ => {
                    best.insert(
                        key,
                        (score, MemoryHit {
                            id,
                            source,
                            source_id,
                            title,
                            snippet,
                            at,
                            meta: serde_json::from_str(&meta).unwrap_or(Value::Object(Default::default())),
                        }),
                    );
                }
            }
        }
        let mut hits: Vec<(f64, MemoryHit)> = best.into_values().collect();
        hits.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
        Ok(hits.into_iter().take(limit).map(|(_, hit)| hit).collect())
    }

    /// The full text behind a hit, for Ask's numbered sources.
    pub fn body_of(&self, id: &str) -> rusqlite::Result<Option<String>> {
        self.conn
            .query_row("SELECT body FROM docs WHERE id = ?1", [id], |r| r.get(0))
            .optional()
    }

    /// A fact the user asked Miku to keep ("ingat ini"). Remembered facts are
    /// their own source: no indexer owns them, retention leaves them, and
    /// clearing another source cannot take them.
    pub fn remember(
        &mut self,
        text: &str,
        title: Option<&str>,
        now: i64,
    ) -> rusqlite::Result<MemoryHit> {
        let body = text.trim().to_string();
        let source_id = next_remember_id(now);
        let doc = MemoryDoc {
            source: "remembered".into(),
            source_id: source_id.clone(),
            title: remember_title(&body, title),
            body: body.clone(),
            at: now,
            meta: Value::Object(Default::default()),
        };
        let id = doc_id("remembered", &source_id, 0);
        // put() honours a Clear: a fact dated at or before the moment the user
        // cleared remembered facts does not sneak back in.
        let _ = self.put(&doc, &id, now)?;
        Ok(MemoryHit {
            id,
            source: doc.source,
            source_id,
            title: doc.title,
            snippet: body,
            at: now,
            meta: Value::Object(Default::default()),
        })
    }

    /// "Yang Miku ingat": every remembered fact, newest first.
    pub fn remembered(&self) -> rusqlite::Result<Vec<MemoryHit>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, source_id, title, body, at FROM docs
             WHERE source = 'remembered' ORDER BY at DESC, rowid DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(MemoryHit {
                id: r.get(0)?,
                source: "remembered".into(),
                source_id: r.get(1)?,
                title: r.get(2)?,
                snippet: r.get(3)?,
                at: r.get(4)?,
                meta: Value::Object(Default::default()),
            })
        })?;
        rows.collect()
    }

    /// Edits one remembered fact in place. None when the id is not a remembered
    /// fact (another source's document is never rewritten this way).
    pub fn update_remembered(
        &mut self,
        id: &str,
        text: &str,
        title: Option<&str>,
        now: i64,
    ) -> rusqlite::Result<Option<MemoryHit>> {
        let body = text.trim().to_string();
        if body.is_empty() {
            return Ok(None);
        }
        let existing: Option<(String, i64)> = self
            .conn
            .query_row(
                "SELECT source_id, at FROM docs WHERE id = ?1 AND source = 'remembered'",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((source_id, at)) = existing else {
            return Ok(None);
        };
        let doc = MemoryDoc {
            source: "remembered".into(),
            source_id: source_id.clone(),
            title: remember_title(&body, title),
            body: body.clone(),
            at,
            meta: Value::Object(Default::default()),
        };
        put_with(&self.conn, &doc, id, now)?;
        Ok(Some(MemoryHit {
            id: id.to_string(),
            source: "remembered".into(),
            source_id,
            title: doc.title,
            snippet: body,
            at,
            meta: Value::Object(Default::default()),
        }))
    }

    /// Forgets one remembered fact. False when the id is not a remembered fact.
    pub fn forget(&mut self, id: &str) -> rusqlite::Result<bool> {
        let changed = self
            .conn
            .execute("DELETE FROM docs WHERE id = ?1 AND source = 'remembered'", [id])?;
        if changed > 0 {
            self.conn.execute("DELETE FROM doc_vec WHERE id = ?1", [id])?;
        }
        Ok(changed > 0)
    }

    /// One day's documents, oldest first, for the journal timeline.
    pub fn journal(&self, from: i64, to: i64, limit: usize) -> rusqlite::Result<Vec<JournalDoc>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, source, source_id, title, substr(body, 1, 1600), at, meta
             FROM docs WHERE at >= ?1 AND at < ?2 ORDER BY at ASC, rowid ASC LIMIT ?3",
        )?;
        let rows = stmt.query_map(params![from, to, limit as i64], |r| {
            let meta: String = r.get(6)?;
            Ok(JournalDoc {
                id: r.get(0)?,
                source: r.get(1)?,
                source_id: r.get(2)?,
                title: r.get(3)?,
                body: r.get(4)?,
                at: r.get(5)?,
                meta: serde_json::from_str(&meta).unwrap_or(Value::Object(Default::default())),
            })
        })?;
        rows.collect()
    }

    /// How many documents have a vector for this model.
    pub fn vec_stats(&self, model: &str) -> rusqlite::Result<VectorStats> {
        let total: i64 = self.conn.query_row("SELECT COUNT(*) FROM docs", [], |r| r.get(0))?;
        let indexed: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM doc_vec v JOIN docs d ON d.id = v.id WHERE v.model = ?1",
            [model],
            |r| r.get(0),
        )?;
        Ok(VectorStats { indexed, total })
    }

    /// Documents with no vector for this model yet, newest first, as
    /// (id, embed text). The embed model needs the text, not the markup.
    pub fn docs_without_vec(
        &self,
        model: &str,
        limit: usize,
    ) -> rusqlite::Result<Vec<(String, String)>> {
        let mut stmt = self.conn.prepare(
            "SELECT d.id, d.title, d.body FROM docs d
             LEFT JOIN doc_vec v ON v.id = d.id AND v.model = ?1
             WHERE v.id IS NULL ORDER BY d.at DESC, d.rowid DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![model, limit as i64], |r| {
            let id: String = r.get(0)?;
            let title: String = r.get(1)?;
            let body: String = r.get(2)?;
            Ok((id, embed_text(&title, &body)))
        })?;
        rows.collect()
    }

    /// The same (id, embed text) for specific documents that still lack a
    /// vector for `model` — a fact that was just written or edited. Ids that
    /// no longer exist, or already have a vector, are skipped.
    pub fn embed_texts_by_ids(
        &self,
        model: &str,
        ids: &[String],
    ) -> rusqlite::Result<Vec<(String, String)>> {
        let mut stmt = self.conn.prepare(
            "SELECT d.id, d.title, d.body FROM docs d
             LEFT JOIN doc_vec v ON v.id = d.id AND v.model = ?1
             WHERE d.id = ?2 AND v.id IS NULL",
        )?;
        let mut out = Vec::new();
        for id in ids {
            let row = stmt
                .query_row(params![model, id], |r| {
                    let id: String = r.get(0)?;
                    let title: String = r.get(1)?;
                    let body: String = r.get(2)?;
                    Ok((id, embed_text(&title, &body)))
                })
                .optional()?;
            if let Some(row) = row {
                out.push(row);
            }
        }
        Ok(out)
    }

    /// Stores (or replaces) the vector of one document. A document keeps one
    /// vector: rebuilding with another model overwrites the old one.
    pub fn set_vec(&mut self, id: &str, model: &str, vec: &[f32]) -> rusqlite::Result<()> {
        let mut bytes = Vec::with_capacity(vec.len() * 4);
        for v in vec {
            bytes.extend_from_slice(&v.to_le_bytes());
        }
        self.conn.execute(
            "INSERT INTO doc_vec(id, model, dim, vec) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(id) DO UPDATE SET model = excluded.model, dim = excluded.dim, vec = excluded.vec",
            params![id, model, vec.len() as i64, bytes],
        )?;
        Ok(())
    }

    /// Drops every vector (the semantic index resets; facts stay).
    pub fn clear_vecs(&mut self) -> rusqlite::Result<()> {
        self.conn.execute("DELETE FROM doc_vec", [])?;
        Ok(())
    }

    /// Cosine similarity of the query against every stored vector of `model`,
    /// best first. `source` narrows the comparison to one kind of document
    /// before the top `limit` is taken, so filtering to mail cannot lose mail
    /// to a crowd of notes. Brute force is fine here: the store is one
    /// person's notes.
    pub fn semantic(
        &self,
        model: &str,
        query: &[f32],
        limit: usize,
        source: Option<&str>,
    ) -> rusqlite::Result<Vec<(String, f32)>> {
        let q_norm = vec_norm(query);
        if q_norm == 0.0 {
            return Ok(Vec::new());
        }
        let mut stmt = self.conn.prepare(
            "SELECT v.id, v.vec FROM doc_vec v JOIN docs d ON d.id = v.id
             WHERE v.model = ?1 AND (?2 IS NULL OR d.source = ?2)",
        )?;
        let rows = stmt.query_map(rusqlite::params![model, source], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?))
        })?;
        let mut scores: Vec<(String, f32)> = Vec::new();
        for row in rows {
            let (id, bytes) = row?;
            if bytes.is_empty() || bytes.len() % 4 != 0 {
                continue;
            }
            let vec: Vec<f32> = bytes
                .chunks_exact(4)
                .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))
                .collect();
            if vec.len() != query.len() {
                continue;
            }
            let score = cosine_with_norm(query, q_norm, &vec);
            if score.is_finite() {
                scores.push((id, score));
            }
        }
        scores.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
        scores.truncate(limit);
        Ok(scores)
    }

    /// The hit for one document id: semantic results that lexical search did
    /// not already return come back through here.
    pub fn hit_by_id(&self, id: &str) -> rusqlite::Result<Option<MemoryHit>> {
        self.conn
            .query_row(
                "SELECT id, source, source_id, title, substr(body, 1, 240), at, meta
                 FROM docs WHERE id = ?1",
                [id],
                |r| {
                    let meta: String = r.get(6)?;
                    Ok(MemoryHit {
                        id: r.get(0)?,
                        source: r.get(1)?,
                        source_id: r.get(2)?,
                        title: r.get(3)?,
                        snippet: r.get(4)?,
                        at: r.get(5)?,
                        meta: serde_json::from_str(&meta).unwrap_or(Value::Object(Default::default())),
                    })
                },
            )
            .optional()
    }
}

/// The id a document is stored under. Chunks of the same source_id get `#n`;
/// the first chunk keeps the plain form, so an older index still matches.
pub fn doc_id(source: &str, source_id: &str, chunk: usize) -> String {
    if chunk == 0 {
        format!("{source}:{source_id}")
    } else {
        format!("{source}:{source_id}#{chunk}")
    }
}

fn put_with(conn: &Connection, doc: &MemoryDoc, id: &str, now: i64) -> rusqlite::Result<bool> {
    let meta = doc.meta.to_string();
    let hash = document_hash(doc);
    let changed = conn.execute(
        "INSERT INTO docs (id, source, source_id, title, body, at, meta, hash, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title, body = excluded.body, at = excluded.at,
           meta = excluded.meta, hash = excluded.hash, updated_at = excluded.updated_at
         WHERE docs.hash <> excluded.hash",
        params![id, doc.source, doc.source_id, doc.title, doc.body, doc.at, meta, hash, now],
    )?;
    Ok(changed > 0)
}

/// FNV-1a 64, as 16 hex digits: a stable content hash across runs (unlike
/// DefaultHasher's, which is seeded per process).
/// The stable text of a document: what a reindex compares, and what a Clear's
/// tombstone remembers.
fn document_hash(doc: &MemoryDoc) -> String {
    hash_parts(&[&doc.title, &doc.body, &doc.meta.to_string(), &doc.at.to_string()])
}

pub fn hash_parts(parts: &[&str]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for part in parts {
        for byte in part.as_bytes() {
            hash ^= *byte as u64;
            hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
        // A separator, so ("ab","c") and ("a","bc") differ.
        hash ^= 0xff;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

/// Distinguishes two facts remembered in the same millisecond.
static REMEMBER_SEQ: AtomicU64 = AtomicU64::new(0);

fn next_remember_id(now: i64) -> String {
    let seq = REMEMBER_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{now}-{seq}")
}

/// A remembered fact's title: what the user typed, else the first line of the
/// fact, cut to something a list row can hold.
fn remember_title(body: &str, title: Option<&str>) -> String {
    let given = title.map(str::trim).unwrap_or("");
    let source = if given.is_empty() {
        body.lines().next().unwrap_or("").trim()
    } else {
        given
    };
    let mut out: String = source.chars().take(80).collect();
    out = out.trim().to_string();
    if out.is_empty() {
        "Remembered".into()
    } else {
        out
    }
}

/// What the embedding model sees for a document: its title and the head of
/// its body, bounded so one long mail cannot make a routine embedding slow.
pub fn embed_text(title: &str, body: &str) -> String {
    let mut out = String::new();
    if !title.trim().is_empty() {
        out.push_str(title.trim());
        out.push('\n');
    }
    out.extend(body.trim().chars().take(1500));
    out
}

fn vec_norm(v: &[f32]) -> f32 {
    v.iter().map(|x| x * x).sum::<f32>().sqrt()
}

/// Cosine similarity when the first vector's norm is already known.
fn cosine_with_norm(a: &[f32], a_norm: f32, b: &[f32]) -> f32 {
    if a.len() != b.len() {
        return 0.0;
    }
    let b_norm = vec_norm(b);
    if a_norm == 0.0 || b_norm == 0.0 {
        return 0.0;
    }
    let dot: f32 = a.iter().zip(b).map(|(x, y)| x * y).sum();
    dot / (a_norm * b_norm)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_db(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("miku-memory-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("memory.db")
    }

    fn doc(source: &str, id: &str, title: &str, body: &str, at: i64) -> MemoryDoc {
        MemoryDoc { source: source.into(), source_id: id.into(), title: title.into(), body: body.into(), at, meta: json!({}) }
    }

    fn allowed() -> Vec<String> {
        SOURCES.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn fts5_is_really_there_and_a_note_can_be_found() {
        let path = temp_db("fts");
        let mut store = Store::open(&path).unwrap();
        let d = doc("notes", "n1", "Rapat desain", "Kita membahas warna biru dan logo baru.", 1);
        assert!(store.put(&d, &doc_id("notes", "n1", 0), 1).unwrap());
        let hits = store.search(&crate::memory::search::match_expr("biru").unwrap(), None, &allowed(), 10, 2).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].source_id, "n1");
        assert!(hits[0].snippet.contains("[[biru]]"), "{}", hits[0].snippet);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn the_same_text_twice_is_not_rewritten_and_changes_are() {
        let path = temp_db("hash");
        let mut store = Store::open(&path).unwrap();
        let mut d = doc("notes", "n1", "Rapat", "satu dua tiga", 1);
        assert!(store.put(&d, &doc_id("notes", "n1", 0), 1).unwrap());
        assert!(!store.put(&d, &doc_id("notes", "n1", 0), 2).unwrap());
        d.body = "satu dua empat".into();
        assert!(store.put(&d, &doc_id("notes", "n1", 0), 3).unwrap());
        let hits = store.search(&crate::memory::search::match_expr("empat").unwrap(), None, &allowed(), 10, 4).unwrap();
        assert_eq!(hits.len(), 1);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_deleted_document_leaves_the_index_and_replace_is_atomic() {
        let path = temp_db("replace");
        let mut store = Store::open(&path).unwrap();
        store.replace_source("calendar", &[doc("calendar", "1", "Pagi", "kopi", 10)], 10).unwrap();
        assert_eq!(store.stats().unwrap().total, 1);
        store.remove("calendar", "1").unwrap();
        assert_eq!(store.stats().unwrap().total, 0);
        assert!(store.search(&crate::memory::search::match_expr("kopi").unwrap(), None, &allowed(), 10, 11).unwrap().is_empty());
        store.replace_source("calendar", &[doc("calendar", "2", "Sore", "teh", 20)], 20).unwrap();
        assert_eq!(store.stats().unwrap().sources[0].count, 1);
        let hits = store.search(&crate::memory::search::match_expr("teh").unwrap(), Some("calendar"), &allowed(), 10, 21).unwrap();
        assert_eq!(hits[0].source_id, "2");
        // Clearing everything empties the index too (the FTS optimize and the
        // VACUUM that follow must not take the file down).
        store.clear_user(None, 22).unwrap();
        assert_eq!(store.stats().unwrap().total, 0);
        assert!(store.search(&crate::memory::search::match_expr("teh").unwrap(), None, &allowed(), 10, 22).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn two_chunks_of_one_document_are_one_hit() {
        let path = temp_db("chunks");
        let mut store = Store::open(&path).unwrap();
        store.put(&doc("notes", "n1", "Rapat", "kata awal", 1), &doc_id("notes", "n1", 0), 1).unwrap();
        store.put(&doc("notes", "n1", "Rapat", "kata akhir", 2), &doc_id("notes", "n1", 1), 2).unwrap();
        let hits = store.search(&crate::memory::search::match_expr("kata").unwrap(), None, &allowed(), 10, 3).unwrap();
        assert_eq!(hits.len(), 1, "one source_id, one result");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    #[ignore = "builds 50,000 chunks; run with --ignored for the p95 check"]
    fn fifty_thousand_chunks_answer_under_a_hundred_milliseconds() {
        let path = temp_db("perf");
        let mut store = Store::open(&path).unwrap();
        // One transaction for the setup: 50,000 autocommits would dominate.
        store.conn.execute_batch("BEGIN").unwrap();
        for i in 0..50_000 {
            let d = MemoryDoc {
                at: i,
                ..doc("notes", &format!("n{i}"), "Rapat desain", &format!("catatan proyek desain warna biru nomor {i} dan rapat mingguan"), 0)
            };
            store.put(&d, &doc_id("notes", &format!("n{i}"), 0), 1).unwrap();
        }
        store.conn.execute_batch("COMMIT").unwrap();

        // The worst shape: the words match every document, so FTS5 ranks the
        // whole index before LIMIT trims it.
        let expr = crate::memory::search::match_expr("desain biru").unwrap();
        // Diagnostics: where the time goes in this worst case.
        {
            let started = std::time::Instant::now();
            let n: i64 = store
                .conn
                .query_row("SELECT COUNT(*) FROM docs_fts WHERE docs_fts MATCH ?1", [&expr], |r| r.get(0))
                .unwrap();
            eprintln!("50,000 chunks: count {n} in {:?}", started.elapsed());
            let started = std::time::Instant::now();
            let mut stmt = store
                .conn
                .prepare("SELECT rowid, bm25(docs_fts) FROM docs_fts WHERE docs_fts MATCH ?1 ORDER BY bm25(docs_fts) LIMIT 160")
                .unwrap();
            let rows: Vec<(i64, f64)> = stmt
                .query_map([&expr], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap()
                .map(|r| r.unwrap())
                .collect();
            eprintln!("50,000 chunks: top {} in {:?}", rows.len(), started.elapsed());
        }
        let mut times = Vec::new();
        for _ in 0..30 {
            let started = std::time::Instant::now();
            let hits = store.search(&expr, None, &allowed(), 20, 50_000).unwrap();
            times.push(started.elapsed());
            assert_eq!(hits.len(), 20);
        }
        times.sort();
        let p95 = times[(times.len() * 95 / 100).min(times.len() - 1)];
        // The bundled SQLite follows the profile's opt-level, so an unoptimised
        // test build is slower than the app that ships. The 100 ms target is
        // the release build's.
        let budget = if cfg!(debug_assertions) { 400 } else { 100 };
        eprintln!("50,000 chunks: p95 search {p95:?} (debug, budget {budget} ms)");
        assert!(p95 < std::time::Duration::from_millis(budget), "p95 {p95:?}");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_clear_is_not_undone_by_an_incremental_poll_and_a_rebuild_lifts_it() {
        let path = temp_db("barrier");
        let mut store = Store::open(&path).unwrap();
        let old_mail = doc("mail", "m1", "Lama", "isi lama", 100);
        let old_event = doc("calendar", "c1", "Lama", "kopi lama", 100);
        store.put(&old_mail, &doc_id("mail", "m1", 0), 110).unwrap();
        store.replace_source("calendar", &[old_event.clone()], 110).unwrap();
        assert_eq!(store.stats().unwrap().total, 2);

        store.clear_user(None, 200).unwrap();
        assert_eq!(store.stats().unwrap().total, 0);
        // The Mail poll and the island's next push put the same old items
        // back; the barrier keeps them out. The text differs on purpose: a
        // skipped insert must not be confused with an unchanged hash.
        let old_mail_again = doc("mail", "m1", "Lama", "isi lama berubah", 100);
        assert!(!store.put(&old_mail_again, &doc_id("mail", "m1", 0), 210).unwrap());
        store.replace_source("calendar", &[old_event.clone()], 210).unwrap();
        assert_eq!(store.stats().unwrap().total, 0, "a poll cannot undo a Clear");

        // What arrived after the Clear is welcome.
        let new_mail = doc("mail", "m2", "Baru", "isi baru", 201);
        let new_event = doc("calendar", "c2", "Baru", "teh baru", 201);
        assert!(store.put(&new_mail, &doc_id("mail", "m2", 0), 211).unwrap());
        store.replace_source("calendar", &[new_event], 211).unwrap();
        assert_eq!(store.stats().unwrap().total, 2);

        // A restart: the barrier is in the file, so the same rule holds.
        drop(store);
        let mut store = Store::open(&path).unwrap();
        assert_eq!(store.stats().unwrap().total, 2);
        assert!(!store.put(&old_mail, &doc_id("mail", "m1", 0), 230).unwrap());
        store.replace_source("calendar", &[old_event.clone(), doc("calendar", "c2", "Baru", "teh baru", 201)], 230).unwrap();
        assert_eq!(store.stats().unwrap().total, 2, "a restart does not undo a Clear");

        // Rebuild lifts the barrier: what was there comes back. The island
        // sends its whole calendar back, old and new together.
        store.clear_barriers().unwrap();
        store.replace_source("calendar", &[old_event.clone(), doc("calendar", "c2", "Baru", "teh baru", 201)], 240).unwrap();
        assert!(store.put(&old_mail, &doc_id("mail", "m1", 0), 240).unwrap());
        assert_eq!(store.stats().unwrap().total, 4);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_clear_remembers_a_future_dated_event_and_a_rebuild_brings_it_back() {
        let path = temp_db("future");
        let mut store = Store::open(&path).unwrap();
        let future = doc("gcal", "g1", "Ulang tahun", "ulang tahun minggu depan", 900);
        store.replace_source("gcal", &[future.clone()], 100).unwrap();
        assert_eq!(store.stats().unwrap().total, 1);

        // The Clear is at 200 and the event is dated 900: after the barrier,
        // yet it was already in the index, so it is the same document, not a
        // new one. A future date must not smuggle it back.
        store.clear_user(None, 200).unwrap();
        store.replace_source("gcal", &[future.clone()], 210).unwrap();
        assert_eq!(store.stats().unwrap().total, 0, "a future-dated event does not come back after a Clear");

        // A genuinely new event (another id) comes in at once.
        let new_event = doc("gcal", "g2", "Rapat", "rapat baru", 901);
        store.replace_source("gcal", &[future.clone(), new_event.clone()], 220).unwrap();
        assert_eq!(store.stats().unwrap().total, 1);

        // An edited event is new content: the tombstone compares the text.
        let edited = doc("gcal", "g1", "Ulang tahun", "ulang tahun minggu depan (diubah)", 900);
        store.replace_source("gcal", &[future.clone(), edited, new_event], 230).unwrap();
        assert_eq!(store.stats().unwrap().total, 2);

        // Rebuild forgets every tombstone.
        store.clear_barriers().unwrap();
        store.replace_source("gcal", &[future], 240).unwrap();
        assert_eq!(store.stats().unwrap().total, 1);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_clear_of_one_source_leaves_the_others_alone() {
        let path = temp_db("barrier-one");
        let mut store = Store::open(&path).unwrap();
        store.put(&doc("mail", "m1", "Mail", "kopi", 100), &doc_id("mail", "m1", 0), 110).unwrap();
        store.put(&doc("notes", "n1", "Note", "kopi", 100), &doc_id("notes", "n1", 0), 110).unwrap();
        store.clear_user(Some("mail"), 200).unwrap();
        assert_eq!(store.stats().unwrap().total, 1, "the notes are untouched");
        assert!(!store.put(&doc("mail", "m1", "Mail", "kopi berubah", 100), &doc_id("mail", "m1", 0), 210).unwrap());
        // An identical note is not rewritten (its hash is unchanged), so the
        // assertion is on the documents, not on the return value.
        store.put(&doc("notes", "n1", "Note", "kopi", 100), &doc_id("notes", "n1", 0), 210).unwrap();
        assert_eq!(store.stats().unwrap().total, 1);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_switched_off_source_is_not_searched_but_keeps_its_documents() {
        let path = temp_db("allowed");
        let mut store = Store::open(&path).unwrap();
        store.put(&doc("mail", "m1", "Mail", "proyek biru", 100), &doc_id("mail", "m1", 0), 110).unwrap();
        store.put(&doc("notes", "n1", "Note", "proyek biru", 100), &doc_id("notes", "n1", 0), 110).unwrap();
        let expr = crate::memory::search::match_expr("biru").unwrap();
        let without_mail: Vec<String> = SOURCES.iter().filter(|s| **s != "mail").map(|s| s.to_string()).collect();
        let hits = store.search(&expr, None, &without_mail, 10, 120).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].source, "notes");
        // The document is still there, for the day the switch goes back on.
        assert_eq!(store.stats().unwrap().total, 2);
        assert_eq!(store.search(&expr, None, &allowed(), 10, 120).unwrap().len(), 2);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_clearly_more_relevant_older_document_still_wins() {
        let path = temp_db("ranking");
        let mut store = Store::open(&path).unwrap();
        let now = 1_700_000_000_000_i64;
        let day = 86_400_000_i64;
        // The old note says it five times; the fresh one says it once.
        store.put(&doc("notes", "old", "Rapat", "alpha alpha alpha alpha alpha", now - 300 * day), &doc_id("notes", "old", 0), now).unwrap();
        store.put(&doc("notes", "new", "Rapat", "alpha", now), &doc_id("notes", "new", 0), now).unwrap();
        let hits = store.search(&crate::memory::search::match_expr("alpha").unwrap(), None, &allowed(), 10, now).unwrap();
        assert_eq!(hits[0].source_id, "old", "relevance beats a recency nudge");

        // Equally relevant: the fresh one comes first.
        store.clear_user(None, now + 1).unwrap();
        store.clear_barriers().unwrap();
        store.put(&doc("notes", "old2", "Rapat", "beta", now - 300 * day), &doc_id("notes", "old2", 0), now).unwrap();
        store.put(&doc("notes", "new2", "Rapat", "beta", now), &doc_id("notes", "new2", 0), now).unwrap();
        let hits = store.search(&crate::memory::search::match_expr("beta").unwrap(), None, &allowed(), 10, now).unwrap();
        assert_eq!(hits[0].source_id, "new2");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn retention_also_drops_old_calendar_and_agent_documents() {
        let path = temp_db("retention-more");
        let mut store = Store::open(&path).unwrap();
        let now = 10_000_000_000_000_i64;
        let day = 24 * 60 * 60 * 1000_i64;
        store.put(&doc("calendar", "old", "Lama", "x", now - 365 * day - 1), &doc_id("calendar", "old", 0), now).unwrap();
        store.put(&doc("calendar", "new", "Baru", "x", now - day), &doc_id("calendar", "new", 0), now).unwrap();
        store.put(&doc("agent", "old", "Lama", "y", now - 90 * day - 1), &doc_id("agent", "old", 0), now).unwrap();
        store.put(&doc("agent", "new", "Baru", "y", now - day), &doc_id("agent", "new", 0), now).unwrap();
        store.maybe_retention(now).unwrap();
        let stats = store.stats().unwrap();
        let count = |s: &str| stats.sources.iter().find(|x| x.source == s).map(|x| x.count).unwrap_or(0);
        assert_eq!(count("calendar"), 1);
        assert_eq!(count("agent"), 1);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn retention_keeps_the_newest_notices_and_drops_old_mail() {
        let path = temp_db("retention");
        let mut store = Store::open(&path).unwrap();
        let now = 10_000_000_000_000_i64;
        let mail = MemoryDoc { at: now - KEEP_MAIL_MS - 1, ..doc("mail", "old", "Lama", "x", 0) };
        let mail_new = MemoryDoc { at: now - 1, ..doc("mail", "new", "Baru", "y", 0) };
        store.put(&mail, &doc_id("mail", "old", 0), now).unwrap();
        store.put(&mail_new, &doc_id("mail", "new", 0), now).unwrap();
        for i in 0..120 {
            let d = MemoryDoc { at: i, ..doc("notices", &format!("n{i}"), "Notice", "z", 0) };
            store.put(&d, &doc_id("notices", &format!("n{i}"), 0), now).unwrap();
        }
        store.maybe_retention(now).unwrap();
        let stats = store.stats().unwrap();
        let count = |s: &str| stats.sources.iter().find(|x| x.source == s).map(|x| x.count).unwrap_or(0);
        assert_eq!(count("mail"), 1);
        assert_eq!(count("notices"), 100);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_remembered_fact_is_kept_listed_edited_searched_and_forgotten() {
        let path = temp_db("remember");
        let mut store = Store::open(&path).unwrap();
        let fact = store.remember("Suka kopi tanpa gula", None, 1_000).unwrap();
        assert_eq!(fact.source, "remembered");
        assert_eq!(fact.title, "Suka kopi tanpa gula");
        assert_eq!(fact.at, 1_000);
        // A title can be given, and is cut to a row's length.
        let long = "x".repeat(120);
        let fact2 = store.remember("Isi panjang", Some(&long), 2_000).unwrap();
        assert_eq!(fact2.title.chars().count(), 80);

        // Newest first.
        let all = store.remembered().unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].id, fact2.id);

        // Found through the same index as every other source.
        let hits = store
            .search(&crate::memory::search::match_expr("kopi").unwrap(), Some("remembered"), &allowed(), 10, 1_100)
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].source_id, fact.source_id);
        assert!(hits[0].snippet.contains("[[kopi]]"));

        // Edited in place: same id, new text, old text gone from the index.
        let edited = store.update_remembered(&fact.id, "Suka teh tanpa gula", None, 3_000).unwrap().unwrap();
        assert_eq!(edited.id, fact.id);
        assert_eq!(edited.title, "Suka teh tanpa gula");
        assert!(store
            .search(&crate::memory::search::match_expr("kopi").unwrap(), None, &allowed(), 10, 3_100)
            .unwrap()
            .is_empty());
        assert_eq!(
            store
                .search(&crate::memory::search::match_expr("teh").unwrap(), None, &allowed(), 10, 3_100)
                .unwrap()[0]
                .id,
            fact.id
        );

        // A fact from another source is never rewritten or forgotten this way.
        let note = doc("notes", "n1", "Note", "kopi", 1_000);
        store.put(&note, &doc_id("notes", "n1", 0), 1_100).unwrap();
        assert!(store.update_remembered(&doc_id("notes", "n1", 0), "ubah", None, 3_200).unwrap().is_none());
        assert!(!store.forget(&doc_id("notes", "n1", 0)).unwrap());

        assert!(store.forget(&fact.id).unwrap());
        assert!(!store.forget(&fact.id).unwrap());
        assert_eq!(store.remembered().unwrap().len(), 1);
        assert!(store
            .search(&crate::memory::search::match_expr("teh").unwrap(), None, &allowed(), 10, 3_300)
            .unwrap()
            .is_empty());
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_remembered_fact_survives_retention_and_other_sources_clearing() {
        let path = temp_db("remember-kept");
        let mut store = Store::open(&path).unwrap();
        let now = 10_000_000_000_000_i64;
        let day = 24 * 60 * 60 * 1000_i64;
        let old = store.remember("Fakta lama yang harus diingat", None, now - 400 * day).unwrap();
        store.put(&doc("mail", "m1", "Mail", "kopi", now), &doc_id("mail", "m1", 0), now).unwrap();
        store.maybe_retention(now).unwrap();
        store.clear_user(Some("mail"), now).unwrap();
        let all = store.remembered().unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].id, old.id, "retention and a mail Clear leave remembered facts alone");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn the_journal_lists_one_day_oldest_first_and_never_other_days() {
        let path = temp_db("journal");
        let mut store = Store::open(&path).unwrap();
        // 2026-12-16 00:00 UTC, as millis.
        let day = 1_797_379_200_000_i64;
        let hour = 3_600_000_i64;
        store
            .put(&doc("notes", "later", "Sore", "rapat sore", day + 15 * hour), &doc_id("notes", "later", 0), day)
            .unwrap();
        store
            .put(&doc("calendar", "first", "Pagi", "kopi pagi", day + 1 * hour), &doc_id("calendar", "first", 0), day)
            .unwrap();
        store
            .put(&doc("notes", "before", "Kemarin", "lusa", day - hour), &doc_id("notes", "before", 0), day)
            .unwrap();
        store
            .put(&doc("notes", "after", "Besok", "lusa", day + 24 * hour), &doc_id("notes", "after", 0), day)
            .unwrap();
        let docs = store.journal(day, day + 24 * hour, 100).unwrap();
        assert_eq!(docs.len(), 2);
        assert_eq!(docs[0].source_id, "first");
        assert_eq!(docs[1].source_id, "later");
        assert_eq!(docs[0].body, "kopi pagi");
        assert_eq!(docs[0].source, "calendar");
        // A limit bounds the page.
        assert_eq!(store.journal(day, day + 24 * hour, 1).unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn vectors_are_counted_stored_per_model_and_ranked_by_cosine() {
        let path = temp_db("vectors");
        let mut store = Store::open(&path).unwrap();
        let a = doc("notes", "a", "Kopi", "suka kopi", 1);
        let b = doc("notes", "b", "Teh", "suka teh", 2);
        store.put(&a, &doc_id("notes", "a", 0), 10).unwrap();
        store.put(&b, &doc_id("notes", "b", 0), 10).unwrap();
        let ida = doc_id("notes", "a", 0);
        let idb = doc_id("notes", "b", 0);

        // Nothing indexed yet for this model; the embed text carries the title.
        let pending = store.docs_without_vec("m1", 10).unwrap();
        assert_eq!(pending.len(), 2);
        assert!(pending.iter().any(|(id, text)| id == &ida && text.contains("Kopi") && text.contains("suka kopi")));
        assert_eq!(store.vec_stats("m1").unwrap().indexed, 0);
        assert_eq!(store.vec_stats("m1").unwrap().total, 2);

        store.set_vec(&ida, "m1", &[1.0, 0.0]).unwrap();
        store.set_vec(&idb, "m1", &[0.0, 1.0]).unwrap();
        assert_eq!(store.vec_stats("m1").unwrap().indexed, 2);
        assert_eq!(store.docs_without_vec("m1", 10).unwrap().len(), 0);
        // Another model's rows do not count.
        assert_eq!(store.vec_stats("m2").unwrap().indexed, 0);

        let hits = store.semantic("m1", &[0.9, 0.1], 10, None).unwrap();
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].0, ida);
        assert!(hits[0].1 > hits[1].1);
        assert!(hits[0].1 > 0.9);
        // A source filter narrows the comparison before the top list is cut.
        assert_eq!(store.semantic("m1", &[0.9, 0.1], 1, Some("notes")).unwrap().len(), 1);
        assert!(store.semantic("m1", &[0.9, 0.1], 10, Some("mail")).unwrap().is_empty());
        // A dimension mismatch is skipped, a zero query finds nothing.
        assert!(store.semantic("m1", &[1.0, 0.0, 0.0], 10, None).unwrap().is_empty());
        assert!(store.semantic("m1", &[0.0, 0.0], 10, None).unwrap().is_empty());

        // The hit for a semantic result carries the row's text.
        let hit = store.hit_by_id(&ida).unwrap().unwrap();
        assert_eq!(hit.source, "notes");
        assert_eq!(hit.title, "Kopi");
        assert_eq!(hit.snippet, "suka kopi");
        assert!(store.hit_by_id("notes:missing").unwrap().is_none());

        // Rebuilding with another model replaces the vector.
        store.set_vec(&ida, "m2", &[0.0, 1.0]).unwrap();
        assert_eq!(store.vec_stats("m1").unwrap().indexed, 1);
        assert_eq!(store.vec_stats("m2").unwrap().indexed, 1);
        assert_eq!(store.semantic("m2", &[0.0, 1.0], 10, None).unwrap()[0].0, ida);

        // A forgotten fact takes its vector with it; a reset drops them all.
        store.forget(&ida).unwrap();
        assert_eq!(store.vec_stats("m1").unwrap().indexed, 1);
        store.clear_vecs().unwrap();
        assert_eq!(store.vec_stats("m1").unwrap().indexed, 0);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn editing_or_deleting_a_document_throws_away_its_vector() {
        let path = temp_db("vec-fresh");
        let mut store = Store::open(&path).unwrap();
        let id = doc_id("notes", "a", 0);
        store.put(&doc("notes", "a", "Kopi", "suka kopi", 1), &id, 10).unwrap();
        store.set_vec(&id, "m1", &[1.0, 0.0]).unwrap();
        assert_eq!(store.vec_stats("m1").unwrap().indexed, 1);

        // The same text again changes nothing; the vector stays.
        assert!(!store.put(&doc("notes", "a", "Kopi", "suka kopi", 1), &id, 20).unwrap());
        assert_eq!(store.vec_stats("m1").unwrap().indexed, 1);

        assert!(store.embed_texts_by_ids("m1", &[id.clone()]).unwrap().is_empty());

        // New text: the old vector is gone and the document is pending again.
        store.put(&doc("notes", "a", "Kopi", "tidak suka kopi", 1), &id, 30).unwrap();
        assert_eq!(store.vec_stats("m1").unwrap().indexed, 0);
        let pending = store.docs_without_vec("m1", 10).unwrap();
        assert_eq!(pending.len(), 1);
        assert!(pending[0].1.contains("tidak suka kopi"));
        let by_id = store.embed_texts_by_ids("m1", &[id.clone(), "missing".into()]).unwrap();
        assert_eq!(by_id.len(), 1);
        assert_eq!(by_id[0].0, id);
        assert!(by_id[0].1.contains("tidak suka kopi"));

        // A deleted document leaves no vector behind for an id that comes back.
        store.set_vec(&id, "m1", &[1.0, 0.0]).unwrap();
        store.delete_ids(&[id.clone()]).unwrap();
        store.put(&doc("notes", "a", "Kopi", "baru lagi", 1), &id, 40).unwrap();
        assert_eq!(store.vec_stats("m1").unwrap().indexed, 0);
        assert_eq!(store.docs_without_vec("m1", 10).unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}
