//! Session index — reads SQLite metadata + JSONL files, builds/queries Tantivy index.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex as StdMutex, RwLock};

use crate::perf_trace::{elapsed_ms, emit_perf_trace, trace_start, PerfTrace, PerfTraceName};
use crate::session_transcript::{self, Transcript};
use crate::ulog_warn;

use tantivy::{doc, Index, IndexReader, IndexWriter, ReloadPolicy, TantivyError, Term};

use super::schema::{self, SessionFields, SESSION_SCHEMA_VERSION as SCHEMA_VERSION};
use super::searcher::{SessionSearchHit, SessionSearchResult};
use super::tokenizer;
use super::util::{byte_to_utf16, ceil_char_boundary, floor_char_boundary};

#[path = "session_history.rs"]
pub(super) mod history;
#[path = "session_query.rs"]
mod query;

#[path = "session_source.rs"]
mod source;

#[derive(Debug, Default)]
pub(super) struct IndexStats {
    pub rebuilt: usize,
    pub updated: usize,
    pub deleted: usize,
    pub errors: usize,
}

const INDEX_RECOVERY_REQUIRED: &str = "[recoverable-tantivy-corruption]";

/// Owns the replaceable, derived session-search index.
///
/// Normal reads and writes share the read side of `state`; Tantivy's writer
/// mutex still serializes mutations while searches remain concurrent. The
/// write side is used only to replace a confirmed-corrupt derived index from
/// authoritative `SQLite metadata` + JSONL data.
pub struct SessionIndex {
    queries: query::QueryControl,
    state: RwLock<Option<SessionIndexState>>,
    index_dir: PathBuf,
    data_dir: PathBuf,
}

struct SessionIndexState {
    history_pages: StdMutex<HashMap<String, history::Snapshot>>,
    searches: StdMutex<HashMap<String, std::sync::Arc<query::SearchSnapshot>>>,
    index: Index,
    reader: IndexReader,
    writer: StdMutex<IndexWriter>,
    version: StdMutex<Option<crate::session_index::Version>>,
    fields: SessionFields,
    /// Disposable fold cursors, never persisted without their projection. Keep
    /// at most four recently indexed sessions and 128 MiB of source log data.
    transcripts: StdMutex<VecDeque<(String, Transcript)>>,
}

impl SessionIndex {
    pub fn new(index_dir: PathBuf, data_dir: PathBuf) -> Result<Self, String> {
        let state = match SessionIndexState::open(index_dir.clone()) {
            Ok(state) => state,
            Err(error) if is_recoverable_index_error(&error) => {
                ulog_warn!(
                    "[search] Session index is corrupt during open; rebuilding derived index: {}",
                    error
                );
                reset_session_index_dir(&index_dir)?;
                SessionIndexState::open(index_dir.clone())?
            }
            Err(error) => return Err(error),
        };
        Ok(Self {
            queries: query::QueryControl::default(),
            state: RwLock::new(Some(state)),
            index_dir,
            data_dir,
        })
    }

    fn with_recovery<T>(
        &self,
        operation: &str,
        action: impl Fn(&SessionIndexState) -> Result<T, String>,
    ) -> Result<T, String> {
        let first_result = {
            let state = self
                .state
                .read()
                .map_err(|e| format!("session index state lock poisoned: {}", e))?;
            match state.as_ref() {
                Some(state) => action(state),
                None => Err(INDEX_RECOVERY_REQUIRED.to_string()),
            }
        };
        match first_result {
            Ok(value) => return Ok(value),
            Err(error) if is_recoverable_index_error(&error) => {}
            Err(error) => return Err(error),
        }

        // A concurrent caller may have repaired the index while we waited for
        // exclusive ownership. Re-run once before electing this caller to rebuild.
        let mut state = self
            .state
            .write()
            .map_err(|e| format!("session index state lock poisoned: {}", e))?;
        if let Some(current) = state.as_ref() {
            match action(current) {
                Ok(value) => return Ok(value),
                Err(error) if is_recoverable_index_error(&error) => {}
                Err(error) => return Err(error),
            }
        }

        ulog_warn!(
            "[search] Session index corruption detected during {}; rebuilding derived index",
            operation
        );

        // Drop all Tantivy handles before removing the directory. This is
        // required on Windows, where mapped segment files cannot be unlinked.
        drop(state.take());
        reset_session_index_dir(&self.index_dir)?;
        let rebuilt = SessionIndexState::open(self.index_dir.clone())?;
        let rebuild_result = rebuilt.reconcile(&self.data_dir, None);
        *state = Some(rebuilt);
        rebuild_result?;

        action(
            state
                .as_ref()
                .expect("rebuilt session index must be installed"),
        )
    }

    pub(super) fn reconcile(
        &self,
        changed_files: Option<&HashSet<String>>,
    ) -> Result<IndexStats, String> {
        self.with_recovery("session indexing", |state| {
            state.reconcile(&self.data_dir, changed_files)
        })
    }

    #[cfg(test)]
    fn reindex_one(&self, id: &str) -> IndexStats {
        self.reconcile(Some(&HashSet::from([id.to_owned()])))
            .unwrap()
    }

    #[cfg(test)]
    pub fn search(&self, query: &str, limit: usize) -> Result<SessionSearchResult, String> {
        self.search_with_tag(query, limit, None)
    }

    #[cfg(test)]
    pub fn search_with_tag(
        &self,
        query: &str,
        limit: usize,
        tag: Option<&str>,
    ) -> Result<SessionSearchResult, String> {
        self.with_recovery("session search", |state| {
            state.search(query, limit, &self.data_dir, tag)
        })
    }

    pub fn doc_count(&self) -> Result<u64, String> {
        let state = self
            .state
            .read()
            .map_err(|e| format!("session index state lock poisoned: {}", e))?;
        state
            .as_ref()
            .map(SessionIndexState::doc_count)
            .ok_or_else(|| "session index recovery is pending".to_string())
    }

    #[cfg(test)]
    fn read_session_offset(&self, session_id: &str) -> u64 {
        let state = self.state.read().unwrap();
        state
            .as_ref()
            .unwrap()
            .committed_manifest()
            .unwrap()
            .and_then(|manifest| manifest.get(session_id).map(|stamp| stamp.bytes))
            .unwrap_or(0)
    }
}

impl SessionIndexState {
    /// Open or create the session index at the given directory.
    fn open(index_dir: PathBuf) -> Result<Self, String> {
        fs::create_dir_all(&index_dir)
            .map_err(|e| format!("Failed to create session index dir: {}", e))?;

        let (schema, fields) = schema::session_schema();
        let version_file = index_dir.join(".schema_version");
        let stored_version = fs::read_to_string(&version_file)
            .ok()
            .and_then(|s| s.trim().parse::<u32>().ok());

        // If the stored schema version mismatches, wipe and recreate.
        if stored_version != Some(SCHEMA_VERSION) && index_dir.join("meta.json").exists() {
            ulog_warn!(
                "[search] Session index schema version mismatch (stored={:?}, current={}), rebuilding",
                stored_version,
                SCHEMA_VERSION
            );
            // Remove contents but keep directory.
            if let Ok(entries) = fs::read_dir(&index_dir) {
                for entry in entries.flatten() {
                    let _ =
                        fs::remove_file(entry.path()).or_else(|_| fs::remove_dir_all(entry.path()));
                }
            }
        }

        // Open or create index
        let index = if index_dir.join("meta.json").exists() {
            Index::open_in_dir(&index_dir)
                .map_err(|e| tantivy_error("Failed to open session index", e))?
        } else {
            Index::create_in_dir(&index_dir, schema)
                .map_err(|e| tantivy_error("Failed to create session index", e))?
        };

        // Persist current schema version marker.
        let _ = fs::write(&version_file, SCHEMA_VERSION.to_string());

        // Register Chinese tokenizer. MUST happen before creating the writer
        // so docs are tokenized with jieba at index time (tantivy snapshots
        // the tokenizer manager when the writer is created).
        index.tokenizers().register(
            tokenizer::TOKENIZER_NAME,
            tokenizer::build_chinese_tokenizer(),
        );

        // 50MB writer heap — sufficient for desktop usage. Tantivy/OS owns the
        // lock lifetime; pathname existence alone does not prove a stale lock.
        let writer = index
            .writer(50_000_000)
            .map_err(|e| tantivy_error("Failed to create index writer", e))?;

        let reader = index
            .reader_builder()
            .reload_policy(ReloadPolicy::OnCommitWithDelay)
            .try_into()
            .map_err(|e| tantivy_error("Failed to create index reader", e))?;

        Ok(Self {
            history_pages: StdMutex::new(HashMap::new()),
            searches: StdMutex::new(HashMap::new()),
            index,
            reader,
            writer: StdMutex::new(writer),
            version: StdMutex::new(None),
            fields,
            transcripts: StdMutex::new(VecDeque::new()),
        })
    }

    fn reconcile(
        &self,
        data: &Path,
        changed_files: Option<&HashSet<String>>,
    ) -> Result<IndexStats, String> {
        let mut writer = self.writer.lock().map_err(|e| e.to_string())?;
        let mut version = self.version.lock().map_err(|e| e.to_string())?;
        let changes = crate::session_index::changes(
            data,
            changed_files.and(version.as_ref()),
            changed_files.unwrap_or(&HashSet::new()),
        )?;
        if changes.selected.as_ref().is_some_and(|set| set.is_empty()) {
            return Ok(IndexStats::default());
        }
        let mut cursors = self.transcripts.lock().map_err(|e| e.to_string())?;
        let result = self.apply_batch(
            data,
            changes.rows.iter(),
            changed_files,
            changes.selected.as_ref(),
            &mut writer,
            &mut cursors,
        );
        if result.is_ok() {
            // Skipping a bad source is a completed change. Its next file
            // event or SQLite revision will select it again, not every tick.
            *version = Some(changes.version);
        } else {
            *version = None;
            // No subsequent batch may commit a partially applied change or
            // extend an in-memory projection that never made it to disk.
            cursors.clear();
            writer
                .rollback()
                .map_err(|e| tantivy_error("rollback session index", e))?;
        }
        result
    }

    /// A fresh index has no commit payload until the first document is
    /// written. None means an existing baseline cannot be trusted.
    fn committed_manifest(&self) -> Result<Option<source::Manifest>, String> {
        let metas = self
            .index
            .load_metas()
            .map_err(|e| tantivy_error("read session commit", e))?;
        Ok(match metas.payload.as_deref() {
            Some(payload) => source::decode(payload),
            None if metas.segments.is_empty() => Some(source::Manifest::new()),
            None => None,
        })
    }

    fn apply_batch<'a>(
        &self,
        data: &Path,
        sessions: impl Iterator<Item = &'a serde_json::Value>,
        changed_files: Option<&HashSet<String>>,
        selected: Option<&crate::session_index::Selection>,
        writer: &mut IndexWriter,
        cursors: &mut VecDeque<(String, Transcript)>,
    ) -> Result<IndexStats, String> {
        let sessions_dir = data.join("sessions");
        let saved = self.committed_manifest()?;
        // Pre-upgrade indices and broken commit payloads cannot prove any
        // binding. Reset documents in the same commit as their replacement.
        let reset = saved.is_none();
        // An incremental selection cannot replace a damaged baseline. Take
        // a full snapshot before touching the writer. Advancing only to the
        // earlier sequence is safe, concurrent changes will be observed again.
        if reset && selected.is_some() {
            let full = crate::session_index::list(data, None, None)?;
            return self.apply_batch(data, full.iter(), None, None, writer, cursors);
        }
        if reset {
            ulog_warn!(
                "[search] Missing or invalid session fingerprints, rebuilding derived documents"
            );
            writer
                .delete_all_documents()
                .map_err(|e| tantivy_error("reset session index", e))?;
            cursors.clear();
        }
        let mut manifest = saved.unwrap_or_default();
        let mut stats = IndexStats::default();
        let mut retained = HashSet::new();
        for meta in sessions {
            let Some(id) = meta["id"].as_str() else {
                continue;
            };
            if !session_transcript::is_indexed_v2(meta)
                || !session_transcript::is_valid_session_id(id)
                || !crate::session_visibility::is_history_visible_session(meta, &sessions_dir)
                || !retained.insert(id)
            {
                continue;
            }
            let started = trace_start();
            let metadata = source::metadata_hash(meta);
            let matching = manifest.get(id).filter(|stamp| stamp.metadata == metadata);
            // The commit itself is also the watcher's metadata baseline.
            // A metadata-only tick needs no file reads for unaffected rows.
            if matching.is_some() && changed_files.is_some_and(|ids| !ids.contains(id)) {
                continue;
            }
            match source::read(data, id, meta, metadata, matching, cursors) {
                Ok(None) => {}
                Ok(Some((mut stamp, change))) => {
                    let existed = manifest.contains_key(id);
                    let full = self.apply_change(
                        writer, cursors, meta, change, existed, started, &mut stamp,
                    )?;
                    if full {
                        stats.rebuilt += 1;
                    } else {
                        stats.updated += 1;
                    }
                    manifest.insert(id.to_owned(), stamp);
                }
                Err(error) => {
                    // A conflicting or invalid source cannot keep the last
                    // good hit alive.
                    retained.remove(id);
                    ulog_warn!("[search] Cannot index product transcript {}: {}", id, error);
                    stats.errors += 1;
                }
            }
        }

        // Covers offline deletions, hidden rows, unsupported formats and
        // failed reads. Metadata deletion wins even if a JSONL file remains.
        manifest.retain(|id, _| {
            if selected.is_some_and(|set| !set.affects(id)) || retained.contains(id.as_str()) {
                return true;
            }
            writer.delete_term(Term::from_field_text(self.fields.session_id, id));
            cursors.retain(|(key, _)| key != id);
            stats.deleted += 1;
            false
        });
        if reset || stats.rebuilt + stats.updated + stats.deleted > 0 {
            let payload = source::encode(&manifest)?;
            let mut commit = writer
                .prepare_commit()
                .map_err(|e| tantivy_error("prepare session index", e))?;
            commit.set_payload(&payload);
            commit
                .commit()
                .map_err(|e| tantivy_error("commit session index", e))?;
            self.reader
                .reload()
                .map_err(|e| tantivy_error("reload session index", e))?;
        }
        Ok(stats)
    }

    fn apply_change(
        &self,
        writer: &mut IndexWriter,
        cursors: &mut VecDeque<(String, Transcript)>,
        meta: &serde_json::Value,
        change: source::Change,
        existed: bool,
        started: std::time::Instant,
        stamp: &mut source::Stamp,
    ) -> Result<bool, String> {
        let id = meta["id"].as_str().ok_or("Missing session ID")?;
        let full = match &change {
            source::Change::Legacy { append, .. } => !append,
            source::Change::V2 { touched, .. } => touched.is_none(),
        };
        if full {
            if existed {
                writer.delete_term(Term::from_field_text(self.fields.session_id, id));
            }
        } else {
            delete_message(writer, &self.fields, id, &format!("{id}_title"))?;
        }
        index_message(writer, &self.fields, meta, None, None, 0)?;
        match change {
            source::Change::Legacy { lines, .. } => {
                let cursor = stamp.legacy.get_or_insert_with(Default::default);
                for line in lines.lines() {
                    let position = cursor.next_line;
                    cursor.next_line += 1;
                    if line.trim().is_empty() {
                        continue;
                    }
                    match serde_json::from_str::<serde_json::Value>(line) {
                        Ok(message) => {
                            stamp.unreadable |= history::damaged(&message);
                            cursor.root =
                                implicit_root(&message, cursor.root.as_deref()).map(str::to_owned);
                            index_message(
                                writer,
                                &self.fields,
                                meta,
                                Some(&message),
                                cursor.root.as_deref(),
                                position,
                            )?;
                        }
                        Err(e) => {
                            cursor.root = None;
                            stamp.unreadable = true;
                            ulog_warn!("[search] Invalid legacy message for {}: {}", id, e);
                        }
                    }
                }
                let name = if full {
                    "search_reindex_full"
                } else {
                    "search_reindex_incremental"
                };
                emit_perf_trace(
                    PerfTrace::new(PerfTraceName::StorageIo, name)
                        .duration_ms(elapsed_ms(started))
                        .session_id(Some(id))
                        .size_bytes(lines.len() as u64)
                        .status("ok"),
                );
            }
            source::Change::V2 {
                transcript,
                touched,
            } => {
                let messages = &transcript.projection.messages;
                stamp.unreadable |= messages.values().any(|m| history::damaged(m));
                let mut root = None;
                let order: HashMap<_, _> = transcript
                    .projection
                    .order
                    .iter()
                    .enumerate()
                    .map(|(i, id)| {
                        root = messages.get(id).and_then(|m| implicit_root(m, root));
                        (id.as_str(), (i, root))
                    })
                    .collect();
                let index_one = |writer: &mut IndexWriter, message: &serde_json::Value| {
                    let (pos, root) = order
                        .get(message["id"].as_str().unwrap_or(""))
                        .copied()
                        .unwrap_or_default();
                    index_message(writer, &self.fields, meta, Some(message), root, pos)
                };
                let count = if let Some(touched) = touched {
                    for message_id in &touched {
                        delete_message(writer, &self.fields, id, message_id)?;
                        if let Some(message) = messages.get(message_id) {
                            index_one(writer, message)?;
                        }
                    }
                    touched.len()
                } else {
                    for message in messages.values() {
                        index_one(writer, message)?;
                    }
                    messages.len()
                };
                let duration_ms = elapsed_ms(started);
                let bytes = transcript.valid_bytes;
                if transcript.tail != session_transcript::Tail::Clean || duration_ms >= 500.0 {
                    emit_perf_trace(
                        PerfTrace::new(PerfTraceName::StorageIo, "search_reindex_v2")
                            .duration_ms(duration_ms)
                            .session_id(Some(id))
                            .count(count as u64)
                            .size_bytes(bytes)
                            .status("ok")
                            .detail("full", full)
                            .detail("revision", transcript.revision)
                            .detail("tail", format!("{:?}", transcript.tail)),
                    );
                }
                const CACHE_BYTES: u64 = 128 * 1024 * 1024;
                if bytes <= CACHE_BYTES {
                    while cursors.len() >= 4
                        || cursors.iter().map(|(_, t)| t.valid_bytes).sum::<u64>() + bytes
                            > CACHE_BYTES
                    {
                        cursors.pop_front();
                    }
                    cursors.push_back((id.to_owned(), *transcript));
                }
            }
        }
        Ok(full)
    }

    pub fn doc_count(&self) -> u64 {
        self.reader.searcher().num_docs()
    }
}

fn delete_message(
    writer: &mut IndexWriter,
    fields: &SessionFields,
    session_id: &str,
    message_id: &str,
) -> Result<(), String> {
    use tantivy::query::{BooleanQuery, Occur, TermQuery};
    use tantivy::schema::IndexRecordOption;
    // Builtin message IDs are session-local numbers. Never delete a term by
    // message ID alone, or updating one session erases another's document.
    let query = BooleanQuery::new(vec![
        (
            Occur::Must,
            Box::new(TermQuery::new(
                Term::from_field_text(fields.session_id, session_id),
                IndexRecordOption::Basic,
            )),
        ),
        (
            Occur::Must,
            Box::new(TermQuery::new(
                Term::from_field_text(fields.message_id, message_id),
                IndexRecordOption::Basic,
            )),
        ),
    ]);
    writer
        .delete_query(Box::new(query))
        .map_err(|e| tantivy_error("delete product message", e))?;
    Ok(())
}

// Migrated messages can predate product turn IDs. Group adjacent replies
// for search only, without inventing native turn identities in the transcript.
fn implicit_root<'a>(message: &'a serde_json::Value, previous: Option<&'a str>) -> Option<&'a str> {
    if message["turnId"].is_string() {
        return None;
    }
    match message["role"].as_str()? {
        "assistant" => previous,
        "user"
            if !message["content"]
                .as_str()
                .unwrap_or("")
                .trim_start()
                .starts_with("<system-reminder>") =>
        {
            message["id"].as_str()
        }
        _ => None,
    }
}

fn index_message(
    writer: &mut IndexWriter,
    f: &SessionFields,
    meta: &serde_json::Value,
    message: Option<&serde_json::Value>,
    legacy_root: Option<&str>,
    position: usize,
) -> Result<(), String> {
    let session_id = meta["id"].as_str().ok_or("Missing session ID")?;
    let title = meta["title"].as_str().unwrap_or("New Chat");
    let text = message
        .map(extract_text_content)
        .unwrap_or_else(|| title.to_owned());
    let turn = message.and_then(|m| history::turn_key(m, legacy_root));
    let (history, evidence) = message
        .map(|m| history::project(m, turn.clone(), position))
        .unwrap_or_default();
    if text.is_empty() && history.is_empty() && evidence.is_empty() {
        return Ok(());
    }
    let title = if text.is_empty() { "" } else { title };
    let title_id = format!("{session_id}_title");
    let active = meta["lastActiveAt"].as_str().unwrap_or("");
    writer
        .add_document(doc!(
            f.session_id => session_id,
            f.message_id => message.map_or(title_id.as_str(), |m| m["id"].as_str().unwrap_or("")),
            f.agent_dir => meta["agentDir"].as_str().unwrap_or(""),
            f.role => message.map_or("title", |m| m["role"].as_str().unwrap_or("")),
            f.title => title,
            f.content => if message.is_some() {text.as_str()} else {""},
            f.history => history,
            f.evidence => evidence,
            f.turn_key => turn.as_deref().unwrap_or(""),
            f.position => position as u64,
            f.timestamp => message.and_then(|m| m["timestamp"].as_str()).unwrap_or(active),
            f.last_active_at => active,
            f.source => meta["source"].as_str().unwrap_or("desktop"),
            f.message_count => meta["stats"]["messageCount"].as_u64().unwrap_or(0),
        ))
        .map_err(|e| tantivy_error("index product message", e))?;
    Ok(())
}

fn is_recoverable_index_error(error: &str) -> bool {
    error.starts_with(INDEX_RECOVERY_REQUIRED)
}

fn tantivy_error(context: &str, error: TantivyError) -> String {
    let detail = error.to_string();
    if matches!(error, TantivyError::DataCorruption(_)) || detail.contains("FileDoesNotExist") {
        format!("{} {}: {}", INDEX_RECOVERY_REQUIRED, context, detail)
    } else {
        format!("{}: {}", context, detail)
    }
}

fn reset_session_index_dir(index_dir: &Path) -> Result<(), String> {
    match fs::symlink_metadata(index_dir) {
        Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {
            fs::remove_dir_all(index_dir)
                .map_err(|e| format!("Failed to remove corrupt session index: {}", e))?;
        }
        Ok(_) => fs::remove_file(index_dir)
            .map_err(|e| format!("Failed to remove corrupt session index path: {}", e))?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(format!(
                "Failed to inspect corrupt session index: {}",
                error
            ));
        }
    }
    Ok(())
}

/// Extract text content from a session message JSON.
///
/// MyAgents persists messages in one of three shapes:
/// - user messages: `content` is a plain string
/// - assistant messages: `content` is a string that is itself a JSON-encoded
///   `ContentBlock[]` array (e.g., `"[{\"type\":\"text\",\"text\":\"...\"}]"`)
/// - legacy assistant messages: `content` is a raw JSON array
///
/// We must extract just the `text` blocks, skipping `tool_use` / `tool_result`
/// / `thinking` blocks so only user-facing text is searchable.
fn extract_text_content(msg: &serde_json::Value) -> String {
    history::visible_text(msg)
        .and_then(|(text, collaboration)| (!collaboration).then_some(text))
        .unwrap_or_default()
}

#[cfg(test)]
#[path = "session_transcript_tests.rs"]
mod transcript_tests;

/// Get a text field value from a Tantivy document.
fn get_text_field(doc: &tantivy::TantivyDocument, field: tantivy::schema::Field) -> String {
    doc.get_first(field)
        .and_then(|v| match v {
            tantivy::schema::OwnedValue::Str(s) => Some(s.to_string()),
            _ => None,
        })
        .unwrap_or_default()
}

/// Find highlight positions for query terms in text.
///
/// Returns `[start, end]` offsets in **UTF-16 code units** (the unit JavaScript
/// strings are indexed by). The frontend slices highlights with `text.slice`,
/// which operates on UTF-16 units, so byte offsets would be wildly wrong for
/// Chinese content (3 UTF-8 bytes vs 1 UTF-16 unit per CJK char).
fn find_highlights(text: &str, query_lower: &str) -> Vec<[usize; 2]> {
    let text_lower = text.to_lowercase();
    // text.len() and text_lower.len() may differ for exotic locales (e.g.,
    // German ß, Turkish İ). Since JS slices the ORIGINAL text on the frontend,
    // we must map positions back to `text`. For ASCII/CJK/Latin the two are
    // 1:1 so `min` clamp keeps us safe without introducing drift in practice.
    let mut byte_highlights: Vec<[usize; 2]> = Vec::new();

    for word in query_lower.split_whitespace() {
        if word.is_empty() {
            continue;
        }
        let mut search_from = 0;
        while let Some(pos) = text_lower[search_from..].find(word) {
            let abs_byte = search_from + pos;
            byte_highlights.push([abs_byte, abs_byte + word.len()]);
            search_from = abs_byte + word.len();
        }
    }
    byte_highlights.sort_by_key(|h| h[0]);

    // Convert byte offsets (in text_lower) to UTF-16 offsets on `text`.
    // text_lower and text usually have identical byte layout for our
    // target scripts, so we clamp to char boundaries of `text` to be safe.
    byte_highlights
        .into_iter()
        .map(|[s, e]| {
            let s = floor_char_boundary(text, s.min(text.len()));
            let e = ceil_char_boundary(text, e.min(text.len()));
            [byte_to_utf16(text, s), byte_to_utf16(text, e)]
        })
        .collect()
}

/// Build one excerpt per matched message. Keep the original order and
/// punctuation between nearby hits. Only a real gap warrants an ellipsis.
fn build_snippet(text: &str, words: &[String], multi_message: bool) -> Option<String> {
    let lower = text.to_lowercase();
    let source = if lower.len() == text.len() {
        text
    } else {
        &lower
    };
    let mut matches: Vec<_> = words
        .iter()
        .filter_map(|word| {
            let start = lower.find(word)?;
            Some((
                floor_char_boundary(source, start),
                ceil_char_boundary(source, start + word.len()),
            ))
        })
        .collect();
    matches.sort_unstable();
    let mut groups: Vec<(usize, usize)> = Vec::new();
    for (start, end) in matches {
        if let Some((_, prev)) = groups.last_mut() {
            if start <= *prev || source[*prev..start].chars().nth(20).is_none() {
                *prev = (*prev).max(end);
                continue;
            }
        }
        groups.push((start, end));
    }
    let first = groups.first()?.0;
    let compact = multi_message || groups.len() > 1;
    let left = if compact {
        4
    } else if source.as_bytes()[first.saturating_sub(18)..first].is_ascii() {
        18
    } else {
        9
    };
    // Two lines fit more Latin text. Bound the script check to the excerpt,
    // even for matches near the end of very long messages.
    let right = if compact {
        6
    } else if source.as_bytes()[first..].iter().take(96).all(u8::is_ascii) {
        96
    } else {
        48
    };
    let mut fragments = Vec::new();
    for (at, end) in groups {
        let start = source[..at]
            .char_indices()
            .rev()
            .nth(left - 1)
            .map_or(0, |(i, _)| i);
        let stop = source[end..]
            .char_indices()
            .nth(right)
            .map_or(source.len(), |(i, _)| end + i);
        let mut slice = &source[start..stop];
        if start > 0 {
            if let Some((i, c)) = source[start..at]
                .char_indices()
                .find(|(_, c)| c.is_whitespace() || matches!(c, '。' | '！' | '？'))
            {
                slice = &slice[i + c.len_utf8()..];
            }
        }
        let mut fragment = slice.split_whitespace().collect::<Vec<_>>().join(" ");
        if !compact && start > 0 {
            fragment.insert(0, '…');
        }
        if !compact && stop < source.len() {
            fragment.push('…');
        }
        fragments.push(fragment);
    }
    Some(fragments.join(" … "))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_transcript::v2_fixture;
    use serde_json::json;
    use std::fs::{self, OpenOptions};
    use std::io::Write;

    fn write_session_metadata_with_title(data_dir: &Path, session_id: &str, title: &str) {
        let sessions = json!([
            {
                "id": session_id,
                "title": title,
                "transcriptFormat":2, "agentDir": "/tmp/myagents-test-agent",
                "lastActiveAt": "2026-06-06T00:00:00.000Z",
                "source": "desktop",
                "stats": { "messageCount": 2 }
            }
        ]);
        crate::session_index::seed(data_dir, &sessions);
    }

    fn write_session_metadata_value(data_dir: &Path, session: serde_json::Value) {
        crate::session_index::seed(data_dir, &json!([session]));
    }

    fn write_session_metadata(data_dir: &Path, session_id: &str) {
        write_session_metadata_with_title(data_dir, session_id, "Search Tail Read Contract");
    }

    fn message_line(id: &str, content: &str) -> String {
        format!(
            "{}\n",
            json!({
                "id": id,
                "role": "user",
                "timestamp": "2026-06-06T00:00:00.000Z",
                "content": content
            })
        )
    }

    #[test]
    fn invalid_manifest_during_incremental_refresh_rebuilds_all_sessions() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path();
        fs::create_dir_all(data.join("sessions-v2")).unwrap();
        let rows: Vec<_> = ["first","second"].into_iter().map(|id| {
            v2_fixture::write(data.join(format!("sessions-v2/{id}.jsonl")), message_line("m","needle")).unwrap();
            json!({"id":id,"transcriptFormat":2, "agentDir":"/workspace","title":"test","lastActiveAt":"2026-09-01T00:00:00Z"})
        }).collect();
        crate::session_index::seed(data, &json!(rows));
        let index = SessionIndex::new(data.join("index"), data.to_path_buf()).unwrap();
        index.reconcile(None).unwrap();
        {
            let guard = index.state.read().unwrap();
            let mut writer = guard.as_ref().unwrap().writer.lock().unwrap();
            let mut commit = writer.prepare_commit().unwrap();
            commit.set_payload("invalid");
            commit.commit().unwrap();
        }
        assert_eq!(index.reindex_one("first").rebuilt, 2);
        assert_eq!(index.search("needle", 50).unwrap().total_count, 2);
    }

    #[test]
    fn long_session_does_not_hide_other_matching_sessions_or_total() {
        let temp = tempfile::tempdir().unwrap();
        let sessions_dir = temp.path().join("sessions-v2");
        fs::create_dir_all(&sessions_dir).unwrap();
        let metadata: Vec<_> = (0..3)
            .map(|i| {
                let id = format!("session-{i}");
                let messages = if i == 0 { 200 } else { 1 };
                let body: String = (0..messages)
                    .map(|m| message_line(&format!("m-{m}"), "needle"))
                    .collect();
                v2_fixture::write(sessions_dir.join(format!("{id}.jsonl")), body).unwrap();
                json!({"id": id, "title": if i == 0 { "needle" } else { "Other" },
                "transcriptFormat":2, "agentDir": "/workspace", "lastActiveAt": format!("2026-09-0{}T00:00:00Z", i + 1)})
            })
            .collect();
        crate::session_index::seed(&temp.path(), &json!(metadata));
        let index =
            SessionIndex::new(temp.path().join("index"), temp.path().to_path_buf()).unwrap();
        index.reconcile(None).unwrap();
        let result = index.search("needle", 50).unwrap();
        assert_eq!(result.total_count, 3);
        assert_eq!(result.hits.len(), 3);
        assert_eq!(result.hits[0].session_id, "session-2");
    }

    #[test]
    fn extract_text_indexes_only_visible_system_reminder_tail() {
        let content = [
            "<system-reminder>",
            "<myagents-space-issue>",
            "<issue-instruction>hidden issue action</issue-instruction>",
            "<issue>secret facts</issue>",
            "</myagents-space-issue>",
            "</system-reminder>",
            "Space issue delivered",
        ]
        .join("\n");
        let msg = json!({
            "role": "user",
            "content": content
        });

        assert_eq!(extract_text_content(&msg), "Space issue delivered");
    }

    #[test]
    fn sibling_board_leaves_only_the_literal_user_tail_in_each_history_shape() {
        let tail = "<system-reminder>literal user text</system-reminder>";
        let text = format!("<system-reminder>\n<SIBLING_SESSIONS version=\"1\">hidden</SIBLING_SESSIONS>\n</system-reminder>\n{tail}");
        let blocks = json!([{"type":"text","text":text}]);
        for content in [json!(text), blocks.clone(), json!(blocks.to_string())] {
            assert_eq!(
                extract_text_content(&json!({"role":"user","content":content})),
                tail
            );
        }
    }

    #[test]
    fn extract_text_drops_pure_system_reminder_payload() {
        let content = [
            "<system-reminder>",
            "<HEARTBEAT>",
            "<task-result>hidden cron output</task-result>",
            "</HEARTBEAT>",
            "</system-reminder>",
        ]
        .join("\n");
        let msg = json!({
            "role": "user",
            "content": content
        });

        assert_eq!(extract_text_content(&msg), "");
    }

    #[test]
    fn extract_text_keeps_plain_user_message() {
        let msg = json!({
            "role": "user",
            "content": "Find the release notes"
        });

        assert_eq!(extract_text_content(&msg), "Find the release notes");
    }

    #[test]
    fn incremental_reindex_tail_reads_and_indexes_appended_message() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        let sessions_dir = data_dir.join("sessions-v2");
        fs::create_dir_all(&sessions_dir).unwrap();
        let session_id = "tail-read-session";
        write_session_metadata(&data_dir, session_id);

        let jsonl_path = sessions_dir.join(format!("{}.jsonl", session_id));
        v2_fixture::write(
            &jsonl_path,
            message_line("m1", "firstunique searchable text"),
        )
        .unwrap();

        let index = SessionIndex::new(temp.path().join("index"), data_dir.clone()).unwrap();
        assert_eq!(index.reindex_one(session_id).errors, 0);
        let initial_offset = index.read_session_offset(session_id);
        assert!(initial_offset > 0);

        let mut file = OpenOptions::new().append(true).open(&jsonl_path).unwrap();
        file.write_all(
            v2_fixture::delta(2, &message_line("m2", "secondunique appended text")).as_bytes(),
        )
        .unwrap();

        assert_eq!(index.reindex_one(session_id).updated, 1);

        let updated_offset = index.read_session_offset(session_id);
        assert!(updated_offset > initial_offset);
        let result = index.search("secondunique", 10).unwrap();
        assert_eq!(result.total_count, 1);
        assert_eq!(result.hits[0].session_id, session_id);
    }

    #[test]
    fn incremental_reindex_digests_partial_v2_bytes_but_only_indexes_complete_batches() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        let sessions_dir = data_dir.join("sessions-v2");
        fs::create_dir_all(&sessions_dir).unwrap();
        let session_id = "partial-line-session";
        write_session_metadata(&data_dir, session_id);

        let jsonl_path = sessions_dir.join(format!("{}.jsonl", session_id));
        let first = message_line("m1", "stable indexed text");
        v2_fixture::write(&jsonl_path, &first).unwrap();

        let index = SessionIndex::new(temp.path().join("index"), data_dir.clone()).unwrap();
        assert_eq!(index.reindex_one(session_id).errors, 0);
        let stable_offset = index.read_session_offset(session_id);

        let partial = json!({
            "id": "m2",
            "role": "user",
            "timestamp": "2026-06-06T00:00:00.000Z",
            "content": "latercompleted searchable text"
        })
        .to_string();
        let mut file = OpenOptions::new().append(true).open(&jsonl_path).unwrap();
        let partial = v2_fixture::delta(2, &partial);
        file.write_all(&partial.as_bytes()[..partial.len() - 2])
            .unwrap();
        drop(file);

        assert_eq!(index.reindex_one(session_id).errors, 0);
        assert_eq!(
            index.read_session_offset(session_id),
            stable_offset + partial.len() as u64 - 2
        );
        assert_eq!(index.search("latercompleted", 10).unwrap().total_count, 0);

        let mut file = OpenOptions::new().append(true).open(&jsonl_path).unwrap();
        file.write_all(b"}\n").unwrap();
        drop(file);

        assert_eq!(index.reindex_one(session_id).errors, 0);
        assert!(index.read_session_offset(session_id) > stable_offset);
        let result = index.search("latercompleted", 10).unwrap();
        assert_eq!(result.total_count, 1);
        assert_eq!(result.hits[0].session_id, session_id);
    }

    #[test]
    fn incremental_reindex_refreshes_title_when_metadata_changes_with_append() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        let sessions_dir = data_dir.join("sessions-v2");
        fs::create_dir_all(&sessions_dir).unwrap();
        let session_id = "title-refresh-session";
        write_session_metadata_with_title(&data_dir, session_id, "oldtitleunique");

        let jsonl_path = sessions_dir.join(format!("{}.jsonl", session_id));
        v2_fixture::write(&jsonl_path, message_line("m1", "first body text")).unwrap();

        let index = SessionIndex::new(temp.path().join("index"), data_dir.clone()).unwrap();
        assert_eq!(index.reindex_one(session_id).errors, 0);

        write_session_metadata_with_title(&data_dir, session_id, "newtitleunique");
        let mut file = OpenOptions::new().append(true).open(&jsonl_path).unwrap();
        file.write_all(
            v2_fixture::delta(2, &message_line("m2", "appended title refresh body")).as_bytes(),
        )
        .unwrap();

        assert_eq!(index.reindex_one(session_id).errors, 0);

        assert_eq!(index.search("newtitleunique", 10).unwrap().total_count, 1);
        assert_eq!(index.search("oldtitleunique", 10).unwrap().total_count, 0);
    }

    #[test]
    fn incremental_reindex_utf8_split_falls_back_to_full_rebuild() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        let sessions_dir = data_dir.join("sessions-v2");
        fs::create_dir_all(&sessions_dir).unwrap();
        let session_id = "utf8-fallback-session";
        write_session_metadata(&data_dir, session_id);

        let jsonl_path = sessions_dir.join(format!("{}.jsonl", session_id));
        let content = format!(
            "{}{}",
            message_line("m1", "prefix 多字节内容"),
            message_line("m2", "boundaryunique recovered text")
        );
        v2_fixture::write(&jsonl_path, &content).unwrap();

        let bytes = fs::read(&jsonl_path).unwrap();
        let split_offset = bytes
            .windows("多".len())
            .position(|window| window == "多".as_bytes())
            .map(|pos| pos as u64 + 1)
            .unwrap();

        let index = SessionIndex::new(temp.path().join("index"), data_dir.clone()).unwrap();
        // Pre-upgrade offsets have no proof of the corresponding prefix.
        let offsets = temp.path().join("index/offsets");
        fs::create_dir_all(&offsets).unwrap();
        fs::write(
            offsets.join(format!("{session_id}.offset")),
            split_offset.to_string(),
        )
        .unwrap();
        assert_eq!(index.reindex_one(session_id).errors, 0);

        assert_eq!(index.read_session_offset(session_id), bytes.len() as u64);
        let result = index.search("boundaryunique", 10).unwrap();
        assert_eq!(result.total_count, 1);
        assert_eq!(result.hits[0].session_id, session_id);
    }

    #[test]
    fn prepared_session_is_hidden_until_committed() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        let sessions_dir = data_dir.join("sessions-v2");
        fs::create_dir_all(&sessions_dir).unwrap();
        let session_id = "prepared-search-session";

        write_session_metadata_value(
            &data_dir,
            json!({
                "id": session_id,
                "title": "preparedunique",
                "transcriptFormat":2, "agentDir": "/tmp/myagents-test-agent",
                "lastActiveAt": "2026-06-06T00:00:00.000Z",
                "source": "desktop",
                "materializationState": "prepared",
                "stats": { "messageCount": 1 }
            }),
        );
        v2_fixture::write(
            sessions_dir.join(format!("{}.jsonl", session_id)),
            message_line("m1", "preparedbodyunique searchable text"),
        )
        .unwrap();

        let index = SessionIndex::new(
            data_dir.join("search_index").join("sessions"),
            data_dir.clone(),
        )
        .unwrap();
        assert_eq!(index.reindex_one(session_id).errors, 0);

        assert_eq!(index.search("preparedunique", 10).unwrap().total_count, 0);
        assert_eq!(
            index.search("preparedbodyunique", 10).unwrap().total_count,
            0
        );
        assert_eq!(index.read_session_offset(session_id), 0);

        write_session_metadata_value(
            &data_dir,
            json!({
                "id": session_id,
                "title": "committedunique",
                "transcriptFormat":2, "agentDir": "/tmp/myagents-test-agent",
                "lastActiveAt": "2026-06-06T00:00:00.000Z",
                "source": "desktop",
                "stats": { "messageCount": 1 }
            }),
        );
        assert_eq!(index.reindex_one(session_id).errors, 0);

        assert_eq!(index.search("committedunique", 10).unwrap().total_count, 1);
        assert_eq!(
            index.search("preparedbodyunique", 10).unwrap().total_count,
            1
        );
    }

    #[test]
    fn search_filters_stale_hidden_docs_before_cleanup_runs() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        let sessions_dir = data_dir.join("sessions-v2");
        fs::create_dir_all(&sessions_dir).unwrap();
        let session_id = "stale-hidden-query-session";

        write_session_metadata_with_title(&data_dir, session_id, "stalequeryunique");
        v2_fixture::write(
            sessions_dir.join(format!("{}.jsonl", session_id)),
            message_line("m1", "stalequerybodyunique searchable text"),
        )
        .unwrap();

        let index = SessionIndex::new(
            data_dir.join("search_index").join("sessions"),
            data_dir.clone(),
        )
        .unwrap();
        assert_eq!(index.reindex_one(session_id).errors, 0);
        assert_eq!(index.search("stalequeryunique", 10).unwrap().total_count, 1);

        write_session_metadata_value(
            &data_dir,
            json!({
                "id": session_id,
                "title": "stalequeryunique",
                "transcriptFormat":2, "agentDir": "/tmp/myagents-test-agent",
                "lastActiveAt": "2026-06-06T00:00:00.000Z",
                "source": "desktop",
                "materializationState": "prepared",
                "stats": { "messageCount": 1 }
            }),
        );

        assert_eq!(index.search("stalequeryunique", 10).unwrap().total_count, 0);
        assert_eq!(
            index
                .search("stalequerybodyunique", 10)
                .unwrap()
                .total_count,
            0
        );
    }

    #[test]
    fn tag_filter_is_applied_before_top_k_and_reads_fresh_metadata() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        let sessions_dir = data_dir.join("sessions-v2");
        fs::create_dir_all(&sessions_dir).unwrap();

        let sessions: Vec<_> = (0..8)
            .map(|index| {
                let session_id = format!("tag-filter-{index}");
                v2_fixture::write(
                    sessions_dir.join(format!("{session_id}.jsonl")),
                    message_line(&format!("m-{index}"), "sharedquery searchable text"),
                )
                .unwrap();
                json!({
                    "id": session_id,
                    "title": "sharedquery",
                    "transcriptFormat":2, "agentDir": format!("/tmp/myagents-workspace-{index}"),
                    "lastActiveAt": "2026-06-06T00:00:00.000Z",
                    "source": "desktop",
                    "userTags": if index == 7 { json!(["跨工作区"]) } else { json!([]) },
                    "stats": { "messageCount": 1 }
                })
            })
            .collect();
        crate::session_index::seed(&data_dir, &json!(sessions));

        let index = SessionIndex::new(
            data_dir.join("search_index").join("sessions"),
            data_dir.clone(),
        )
        .unwrap();
        index.reconcile(None).unwrap();

        let filtered = index
            .search_with_tag("sharedquery", 1, Some(" 跨工作区 "))
            .unwrap();
        assert_eq!(filtered.total_count, 1);
        assert_eq!(filtered.hits[0].session_id, "tag-filter-7");

        let mut updated = sessions;
        updated[7].as_object_mut().unwrap().remove("userTags");
        updated[0]["userTags"] = json!(["跨工作区"]);
        crate::session_index::seed(&data_dir, &json!(updated));

        let refreshed = index
            .search_with_tag("sharedquery", 1, Some("跨工作区"))
            .unwrap();
        assert_eq!(refreshed.total_count, 1);
        assert_eq!(refreshed.hits[0].session_id, "tag-filter-0");
    }

    #[test]
    fn tag_filter_sanitizes_legacy_arrays_and_surfaces_authority_failures() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        let sessions_dir = data_dir.join("sessions-v2");
        fs::create_dir_all(&sessions_dir).unwrap();
        let session_id = "tag-filter-legacy";
        write_session_metadata_value(
            &data_dir,
            json!({
                "id": session_id,
                "title": "legacytagquery",
                "transcriptFormat":2, "agentDir": "/tmp/myagents-test-agent",
                "lastActiveAt": "2026-06-06T00:00:00.000Z",
                "source": "desktop",
                "userTags": [42, " Cafe\u{301} ", "café", "", "Beta"],
                "stats": { "messageCount": 1 }
            }),
        );
        v2_fixture::write(
            sessions_dir.join(format!("{session_id}.jsonl")),
            message_line("m1", "legacytagquery searchable text"),
        )
        .unwrap();
        let index = SessionIndex::new(
            data_dir.join("search_index").join("sessions"),
            data_dir.clone(),
        )
        .unwrap();
        index.reconcile(None).unwrap();

        assert_eq!(
            index
                .search_with_tag("legacytagquery", 10, Some("CAFÉ"))
                .unwrap()
                .total_count,
            1
        );

        fs::write(data_dir.join("sessions.sqlite/identity"), "invalid").unwrap();
        let error = index
            .search_with_tag("legacytagquery", 10, Some("café"))
            .unwrap_err();
        assert!(error.contains("Session metadata unavailable"));
    }

    #[test]
    fn legacy_managed_codex_empty_draft_deletes_stale_index_docs() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        let sessions_dir = data_dir.join("sessions-v2");
        fs::create_dir_all(&sessions_dir).unwrap();
        let session_id = "legacy-managed-codex-draft";

        write_session_metadata_with_title(&data_dir, session_id, "staledraftunique");
        let jsonl_path = sessions_dir.join(format!("{}.jsonl", session_id));
        v2_fixture::write(
            &jsonl_path,
            message_line("m1", "stalecontentunique searchable text"),
        )
        .unwrap();

        let index = SessionIndex::new(
            data_dir.join("search_index").join("sessions"),
            data_dir.clone(),
        )
        .unwrap();
        assert_eq!(index.reindex_one(session_id).errors, 0);
        assert_eq!(index.search("staledraftunique", 10).unwrap().total_count, 1);
        assert_eq!(
            index.search("stalecontentunique", 10).unwrap().total_count,
            1
        );

        fs::remove_file(&jsonl_path).unwrap();
        write_session_metadata_value(
            &data_dir,
            json!({
                "id": session_id,
                "title": "New Chat",
                "agentDir": "/tmp/myagents-test-agent",
                "lastActiveAt": "2026-06-06T00:00:00.000Z",
                "source": "desktop",
                "runtime": "codex",
                "runtimeSource": "managed-provider",
                "providerId": "codex-sub",
                "origin": { "kind": "desktop", "surface": "agent_card" },
                "stats": { "messageCount": 0 }
            }),
        );

        index.reconcile(None).unwrap();

        assert_eq!(index.search("staledraftunique", 10).unwrap().total_count, 0);
        assert_eq!(
            index.search("stalecontentunique", 10).unwrap().total_count,
            0
        );
    }

    #[test]
    fn missing_delete_segment_rebuilds_derived_index_without_touching_session_data() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        let sessions_dir = data_dir.join("sessions-v2");
        let index_dir = data_dir.join("search_index").join("sessions");
        fs::create_dir_all(&sessions_dir).unwrap();
        let session_id = "missing-delete-segment";
        let keeper_id = "missing-delete-segment-keeper";
        crate::session_index::seed(
            &data_dir,
            &json!([
                {
                    "id": session_id,
                    "title": "recoverableunique",
                    "transcriptFormat":2, "agentDir": "/tmp/myagents-test-agent",
                    "lastActiveAt": "2026-06-06T00:00:00.000Z",
                    "source": "desktop",
                    "stats": { "messageCount": 1 }
                },
                {
                    "id": keeper_id,
                    "title": "keeperunique",
                    "transcriptFormat":2, "agentDir": "/tmp/myagents-test-agent",
                    "lastActiveAt": "2026-06-06T00:00:00.000Z",
                    "source": "desktop",
                    "stats": { "messageCount": 1 }
                }
            ]),
        );
        let jsonl_path = sessions_dir.join(format!("{}.jsonl", session_id));
        v2_fixture::write(
            &jsonl_path,
            message_line("m1", "recoverablebodyunique searchable text"),
        )
        .unwrap();
        v2_fixture::write(
            sessions_dir.join(format!("{}.jsonl", keeper_id)),
            message_line("m2", "keeperbodyunique searchable text"),
        )
        .unwrap();
        let transcript_before = fs::read(&jsonl_path).unwrap();

        let index = SessionIndex::new(index_dir.clone(), data_dir.clone()).unwrap();
        index.reconcile(None).unwrap();
        assert_eq!(
            index.search("recoverableunique", 10).unwrap().total_count,
            1
        );
        assert_eq!(index.search("keeperunique", 10).unwrap().total_count, 1);

        let mut rows = crate::session_index::list(&data_dir, None, None).unwrap();
        rows[1]["title"] = json!("recoveredkeeperunique");
        crate::session_index::seed(&data_dir, &json!(rows));
        let metadata_before = crate::session_index::list(&data_dir, None, None).unwrap();

        drop(index);

        // Construct the corrupt state directly. Tantivy may optimize a real
        // delete into a segment rewrite, so relying on it to emit a `.del`
        // file makes this recovery test platform-dependent.
        let index_meta_path = index_dir.join("meta.json");
        let mut index_meta: serde_json::Value =
            serde_json::from_slice(&fs::read(&index_meta_path).unwrap()).unwrap();
        let opstamp = index_meta["opstamp"].as_u64().unwrap();
        let segment = index_meta["segments"]
            .as_array_mut()
            .and_then(|segments| segments.first_mut())
            .unwrap();
        segment["deletes"] = json!({
            "num_deleted_docs": 1,
            "opstamp": opstamp,
        });
        fs::write(
            &index_meta_path,
            serde_json::to_vec_pretty(&index_meta).unwrap(),
        )
        .unwrap();

        let index = SessionIndex::new(index_dir, data_dir.clone()).unwrap();
        index.reconcile(None).unwrap();

        assert_eq!(
            index.search("recoverableunique", 10).unwrap().total_count,
            1
        );
        assert_eq!(
            index
                .search("recoveredkeeperunique", 10)
                .unwrap()
                .total_count,
            1
        );
        assert_eq!(
            crate::session_index::list(&data_dir, None, None).unwrap(),
            metadata_before
        );
        assert_eq!(fs::read(jsonl_path).unwrap(), transcript_before);
    }

    #[test]
    fn active_writer_lock_is_never_deleted_as_stale() {
        let temp = tempfile::tempdir().unwrap();
        let index_dir = temp.path().join("index");
        let data_dir = temp.path().join("data");
        let first = SessionIndex::new(index_dir.clone(), data_dir.clone()).unwrap();
        let lock_path = index_dir.join(".tantivy-writer.lock");

        assert!(SessionIndex::new(index_dir.clone(), data_dir.clone()).is_err());
        assert!(lock_path.exists());

        drop(first);
        SessionIndex::new(index_dir, data_dir).unwrap();
    }

    #[test]
    fn user_query_cannot_impersonate_index_corruption() {
        let temp = tempfile::tempdir().unwrap();
        let index_dir = temp.path().join("index");
        let data_dir = temp.path().join("data");
        let marker = index_dir.join("must-remain");
        let index = SessionIndex::new(index_dir.clone(), data_dir).unwrap();
        fs::write(&marker, "derived-state-marker").unwrap();

        let error = index.search("FileDoesNotExist:anything", 10).unwrap_err();

        assert!(error.contains("Field does not exist"));
        assert!(marker.exists(), "query errors must not reset the index");
    }
}
