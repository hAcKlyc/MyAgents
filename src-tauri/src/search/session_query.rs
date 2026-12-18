//! Query-lifetime Session aggregation and paging. This module is a child of
//! session_indexer so every retained reader is dropped by the same recovery owner.

use super::*;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::super::searcher::{DesktopEvidence, DesktopFilters, Speaker};
use serde_json::Value;
use tantivy::query::{BooleanQuery, Occur, Query};
use tantivy::{DocAddress, Score, Searcher, TERMINATED};
#[path = "session_matches.rs"]
mod matches;
use matches::{Occurrence, Plan};
use tokio::sync::{Notify, OwnedSemaphorePermit, Semaphore};

use super::super::searcher::{SessionSearchPageRequest, SessionSearchRequest};

pub(super) const PAGE_SIZE: usize = 20;
pub(super) const IDLE_TTL: Duration = Duration::from_secs(600);
const CANCELLED: &str = "[search-cancelled]";
const EXPIRED: &str = "[search-expired]";

#[derive(Default)]
pub(super) struct Cancellation {
    cancelled: AtomicBool,
    changed: Notify,
}

impl Cancellation {
    pub(super) fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        self.changed.notify_waiters();
    }

    pub(super) fn check(&self) -> Result<(), String> {
        if self.cancelled.load(Ordering::Acquire) {
            Err(CANCELLED.to_string())
        } else {
            Ok(())
        }
    }

    async fn acquire(&self, gate: Arc<Semaphore>) -> Result<OwnedSemaphorePermit, String> {
        // Register before checking the flag so a superseding input cannot be
        // lost between checking and waiting for the blocking-work permit.
        let notified = self.changed.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        self.check()?;
        tokio::select! {
            result = gate.acquire_owned() => {
                let permit = result.map_err(|_| CANCELLED.to_string())?;
                self.check()?;
                Ok(permit)
            }
            _ = notified => Err(CANCELLED.to_string()),
        }
    }
}

struct Intent {
    generation: u64,
    cancellation: Arc<Cancellation>,
    touched: Instant,
}

pub(super) struct QueryControl {
    intents: StdMutex<HashMap<String, Intent>>,
    pub(super) gate: Arc<Semaphore>,
}

impl Default for QueryControl {
    fn default() -> Self {
        Self {
            intents: StdMutex::new(HashMap::new()),
            gate: Arc::new(Semaphore::new(1)),
        }
    }
}

impl QueryControl {
    fn begin(&self, key: &str, generation: u64) -> Result<Arc<Cancellation>, String> {
        let mut intents = self.intents.lock().map_err(|e| e.to_string())?;
        if let Some(old) = intents.get(key) {
            if generation <= old.generation {
                return Err(CANCELLED.to_string());
            }
            old.cancellation.cancel();
        }
        let cancellation = Arc::new(Cancellation::default());
        intents.insert(
            key.to_string(),
            Intent {
                generation,
                cancellation: cancellation.clone(),
                touched: Instant::now(),
            },
        );
        Ok(cancellation)
    }

    fn current(&self, key: &str, generation: u64) -> Result<Arc<Cancellation>, String> {
        let mut intents = self.intents.lock().map_err(|e| e.to_string())?;
        let intent = intents
            .get_mut(key)
            .filter(|i| i.generation == generation)
            .ok_or_else(|| EXPIRED.to_string())?;
        intent.cancellation.check()?;
        intent.touched = Instant::now();
        Ok(intent.cancellation.clone())
    }

    fn close(&self, key: &str, generation: u64) {
        if let Ok(mut intents) = self.intents.lock() {
            if intents.get(key).is_some_and(|i| i.generation > generation) {
                return;
            }
            if let Some(old) = intents.get(key) {
                old.cancellation.cancel();
            }
            // Preserve the last intent even if close arrives before start.
            // A late invocation of that generation must not resurrect a reader.
            let cancellation = Arc::new(Cancellation::default());
            cancellation.cancel();
            intents.insert(
                key.to_string(),
                Intent {
                    generation,
                    cancellation,
                    touched: Instant::now(),
                },
            );
        }
    }
}

pub(super) struct SearchSnapshot {
    query_id: String,
    generation: u64,
    plan: Plan,
    filters: DesktopFilters,
    partial: bool,
    tag: Option<String>,
    workspaces: Option<Vec<String>>,
    searcher: Searcher,
    sessions: Vec<SearchCandidate>,
    cancellation: Arc<Cancellation>,
    touched: StdMutex<Instant>,
}

struct SearchCandidate {
    id: String,
    last_active_at: String,
    excluded: AtomicBool,
    title_mask: u128,
    body: Option<Occurrence>,
}

fn consumer_key(window: &str, consumer: &str) -> Result<String, String> {
    if consumer.is_empty() || consumer.len() > 128 || consumer.contains('\0') {
        return Err("Invalid search consumer".to_string());
    }
    Ok(format!("{window}\0{consumer}"))
}

impl SessionIndex {
    pub async fn start_search(
        self: &Arc<Self>,
        window: &str,
        request: SessionSearchRequest,
    ) -> Result<SessionSearchResult, String> {
        let key = consumer_key(window, &request.consumer_id)?;
        if request.query.trim().is_empty() || request.query.len() > 4096 {
            return Err("Enter a search query of at most 4096 bytes".to_string());
        }
        let cancellation = self.queries.begin(&key, request.generation)?;
        self.prune_searches();
        let permit = cancellation.acquire(self.queries.gate.clone()).await?;
        let index = self.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let _permit = permit;
            cancellation.check()?;
            index.with_recovery("session search", |state| {
                let start = Instant::now();
                let snapshot = Arc::new(state.prepare_search(
                    &request.query,
                    &index.data_dir,
                    request.tag.as_deref(),
                    (!request.filters.all_visible).then_some(request.workspaces.as_slice()),
                    &request.filters,
                    request.generation,
                    cancellation.clone(),
                )?);
                let mut result =
                    state.read_search_page(&snapshot, &index.data_dir, 0, PAGE_SIZE)?;
                let mut snapshots = state.searches.lock().map_err(|e| e.to_string())?;
                cancellation.check()?;
                snapshots.insert(key.clone(), snapshot);
                result.query_time_ms = start.elapsed().as_secs_f64() * 1000.0;
                Ok(result)
            })
        })
        .await
        .map_err(|e| format!("Session search task failed: {e}"))?
    }

    pub async fn next_search_page(
        self: &Arc<Self>,
        window: &str,
        request: SessionSearchPageRequest,
    ) -> Result<SessionSearchResult, String> {
        let key = consumer_key(window, &request.consumer_id)?;
        let cancellation = self.queries.current(&key, request.generation)?;
        let permit = cancellation.acquire(self.queries.gate.clone()).await?;
        let index = self.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let _permit = permit;
            cancellation.check()?;
            index.with_recovery("session search page", |state| {
                let snapshot = {
                    let mut snapshots = state.searches.lock().map_err(|e| e.to_string())?;
                    snapshots.retain(|_, s| !s.is_expired());
                    snapshots
                        .get(&key)
                        .filter(|s| {
                            s.query_id == request.query_id && s.generation == request.generation
                        })
                        .cloned()
                        .ok_or_else(|| EXPIRED.to_string())?
                };
                *snapshot.touched.lock().map_err(|e| e.to_string())? = Instant::now();
                if let Some(id) = &request.session_id {
                    return state.read_occurrence(&snapshot, &index.data_dir, id, request.cursor);
                }
                state.read_search_page(&snapshot, &index.data_dir, request.cursor, PAGE_SIZE)
            })
        })
        .await
        .map_err(|e| format!("Session search page task failed: {e}"))?
    }

    pub fn close_search(&self, window: &str, consumer: &str, generation: u64) {
        let Ok(key) = consumer_key(window, consumer) else {
            return;
        };
        self.queries.close(&key, generation);
        // Never wait for corruption recovery / disk IO on a command thread.
        // A replacement drops all snapshots; the periodic sweep handles contention.
        if let Ok(state) = self.state.try_read() {
            if let Some(state) = state.as_ref() {
                if let Ok(mut snapshots) = state.searches.lock() {
                    if snapshots
                        .get(&key)
                        .is_some_and(|s| s.generation <= generation)
                    {
                        snapshots.remove(&key);
                    }
                }
            }
        }
    }

    pub fn close_window_searches(&self, window: &str) {
        let prefix = format!("{window}\0");
        if let Ok(mut intents) = self.queries.intents.lock() {
            intents.retain(|key, intent| {
                if key.starts_with(&prefix) {
                    intent.cancellation.cancel();
                    false
                } else {
                    true
                }
            });
        }
        self.prune_searches();
    }

    pub fn prune_searches(&self) {
        if let Ok(mut intents) = self.queries.intents.lock() {
            intents.retain(|_, intent| {
                if intent.touched.elapsed() >= IDLE_TTL {
                    intent.cancellation.cancel();
                    false
                } else {
                    true
                }
            });
        }
        if let Ok(state) = self.state.try_read() {
            if let Some(state) = state.as_ref() {
                if let Ok(mut pages) = state.history_pages.try_lock() {
                    pages.retain(|_, page| page.touched.elapsed() < IDLE_TTL);
                }
                if let Ok(mut snapshots) = state.searches.lock() {
                    snapshots.retain(|_, s| !s.is_expired());
                }
            }
        }
    }
}

impl SearchSnapshot {
    fn is_expired(&self) -> bool {
        self.cancellation.check().is_err()
            || self
                .touched
                .lock()
                .map_or(true, |time| time.elapsed() >= IDLE_TTL)
    }
}

fn metadata_text<'a>(session: &'a Value, field: &str) -> &'a str {
    session.get(field).and_then(Value::as_str).unwrap_or("")
}

pub(super) fn read_eligible_metadata(
    data_dir: &Path,
    tag: Option<&str>,
    workspaces: Option<&[String]>,
) -> Result<HashMap<String, Value>, String> {
    if tag.is_some_and(|t| crate::session_tags::normalize_session_user_tag(t).is_none()) {
        return Err("Invalid Session Tag filter.".to_string());
    }
    let path = data_dir.join("sessions.json");
    let content = match fs::read_to_string(&path) {
        Ok(content) => content,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(HashMap::new()),
        Err(e) => return Err(format!("Failed to read sessions.json for search: {e}")),
    };
    let sessions: Vec<Value> = serde_json::from_str(strip_bom(&content))
        .map_err(|e| format!("Failed to parse sessions.json for search: {e}"))?;
    let scope: Option<HashSet<String>> = workspaces.map(|paths| {
        paths
            .iter()
            .map(|p| crate::cron_task::normalize_path(p))
            .collect()
    });
    let sessions_dir = data_dir.join("sessions");
    Ok(sessions
        .into_iter()
        .filter(|s| {
            crate::session_visibility::is_history_visible_session(s, &sessions_dir)
                && tag.map_or(true, |t| crate::session_tags::session_has_user_tag(s, t))
                && scope.as_ref().map_or(true, |paths| {
                    paths.contains(&crate::cron_task::normalize_path(metadata_text(
                        s, "agentDir",
                    )))
                })
        })
        .filter_map(crate::session_metadata::redact_session_metadata)
        .filter_map(|s| {
            let id = metadata_text(&s, "id").to_string();
            (!id.is_empty()).then_some((id, s))
        })
        .collect())
}

fn desktop_metadata(
    data: &Path,
    tag: Option<&str>,
    workspaces: Option<&[String]>,
    filters: &DesktopFilters,
) -> Result<HashMap<String, Value>, String> {
    let mut rows = read_eligible_metadata(data, tag, workspaces)?;
    if filters.favorite {
        rows.retain(|_, s| s["favorite"] == true);
    }
    if let Some(project) = &filters.project_id {
        if project.is_empty() {
            return Err("Invalid workspace".into());
        }
        let projects = crate::config_io::read_config_json(&data.join("projects.json"))?;
        let projects = projects.as_array().ok_or("Invalid workspace catalog")?;
        let folder = projects
            .iter()
            .find(|p| p["id"] == project.as_str())
            .map(|p| crate::cron_task::normalize_path(metadata_text(p, "path")));
        let legacy = folder.filter(|path| {
            !path.is_empty()
                && projects
                    .iter()
                    .filter(|p| crate::cron_task::normalize_path(metadata_text(p, "path")) == *path)
                    .count()
                    == 1
        });
        rows.retain(|_, s| {
            s["origin"]["kind"] != "registered-agent"
                && match s.get("projectId") {
                    Some(owner) => owner.as_str() == Some(project.as_str()),
                    None => legacy.as_ref().is_some_and(|p| {
                        crate::cron_task::normalize_path(metadata_text(s, "agentDir")) == *p
                    }),
                }
        });
    }
    Ok(rows)
}

impl SessionIndexState {
    #[allow(clippy::too_many_arguments)]
    fn prepare_search(
        &self,
        query_text: &str,
        data_dir: &Path,
        tag: Option<&str>,
        workspaces: Option<&[String]>,
        filters: &DesktopFilters,
        generation: u64,
        cancellation: Arc<Cancellation>,
    ) -> Result<SearchSnapshot, String> {
        cancellation.check()?;
        let plan = Plan::parse(query_text)?;
        let metadata = desktop_metadata(data_dir, tag, workspaces, filters)?;
        let searcher = self.reader.searcher();
        let partial = self
            .index
            .load_metas()
            .map_err(|e| tantivy_error("index coverage", e))?
            .payload
            .as_deref()
            .and_then(source::decode)
            .is_none_or(|stamps| {
                metadata
                    .keys()
                    .any(|id| stamps.get(id).is_none_or(|s| s.unreadable))
            });
        let mut matches = plan.collect(
            &searcher,
            &self.fields,
            filters,
            &metadata,
            None,
            &cancellation,
        )?;
        let mut sessions = Vec::new();
        for (id, s) in metadata {
            cancellation.check()?;
            let title_mask = if filters.speaker.is_some() {
                0
            } else {
                plan.title(metadata_text(&s, "title"))
            };
            let body = matches.remove(&id).and_then(|mut v| v.pop());
            if title_mask != 0 || body.is_some() {
                sessions.push(SearchCandidate {
                    id,
                    last_active_at: metadata_text(&s, "lastActiveAt").to_owned(),
                    excluded: AtomicBool::new(false),
                    body,
                    title_mask,
                });
            }
        }
        sessions.sort_by_cached_key(|s| {
            let time = chrono::DateTime::parse_from_rfc3339(&s.last_active_at)
                .ok()
                .map(|t| t.timestamp_millis());
            let quality = filters.relevant.then(|| {
                (
                    s.body.as_ref().map_or(0, Occurrence::rank),
                    s.title_mask != 0,
                    s.body.as_ref().map_or(0, |m| m.score.to_bits()),
                )
            });
            (
                std::cmp::Reverse(quality),
                std::cmp::Reverse(time),
                s.id.clone(),
            )
        });
        cancellation.check()?;
        Ok(SearchSnapshot {
            query_id: uuid::Uuid::new_v4().to_string(),
            generation,
            plan,
            filters: filters.clone(),
            partial,
            tag: tag.map(str::to_string),
            workspaces: workspaces.map(<[String]>::to_vec),
            searcher,
            sessions,
            cancellation,
            touched: StdMutex::new(Instant::now()),
        })
    }

    fn read_occurrence(
        &self,
        snap: &SearchSnapshot,
        dir: &Path,
        id: &str,
        at: usize,
    ) -> Result<SessionSearchResult, String> {
        let start = Instant::now();
        let candidate = snap
            .sessions
            .iter()
            .find(|s| s.id == id && !s.excluded.load(Ordering::Relaxed))
            .ok_or(EXPIRED)?;
        let metadata = desktop_metadata(
            dir,
            snap.tag.as_deref(),
            snap.workspaces.as_deref(),
            &snap.filters,
        )?;
        let session = metadata.get(id).ok_or(EXPIRED)?;
        let hits = snap
            .plan
            .collect(
                &snap.searcher,
                &self.fields,
                &snap.filters,
                &metadata,
                Some(id),
                &snap.cancellation,
            )?
            .remove(id)
            .ok_or(EXPIRED)?;
        let hit = self.hit(
            snap,
            candidate,
            session,
            Some(hits.get(at).ok_or(EXPIRED)?),
            Some(hits.len()),
        )?;
        snap.cancellation.check()?;
        Ok(SessionSearchResult {
            query_id: snap.query_id.clone(),
            next_cursor: None,
            removed_session_ids: Vec::new(),
            total_count: 1,
            hits: vec![hit],
            partial: snap.partial,
            query_time_ms: start.elapsed().as_secs_f64() * 1000.,
        })
    }

    fn hit(
        &self,
        snap: &SearchSnapshot,
        candidate: &SearchCandidate,
        session: &Value,
        body: Option<&Occurrence>,
        occurrence_count: Option<usize>,
    ) -> Result<SessionSearchHit, String> {
        use sha2::{Digest, Sha256};
        let title = metadata_text(session, "title").to_string();
        let title_mask = if snap.filters.speaker.is_some() {
            0
        } else {
            snap.plan.title(&title)
        };
        let mut evidence = Vec::new();
        let mut excerpts = Vec::new();
        let mut matched_role = None;
        let mut terms = Vec::new();
        if let Some(body) = body {
            for proof in &body.fragments {
                let doc = snap
                    .searcher
                    .doc::<tantivy::TantivyDocument>(proof.address)
                    .map_err(|e| tantivy_error("Read desktop search match", e))?;
                let content = get_text_field(&doc, self.fields.content);
                let message_id = get_text_field(&doc, self.fields.message_id);
                matched_role.get_or_insert_with(|| get_text_field(&doc, self.fields.role));
                let words = snap.plan.terms(proof.mask);
                let mut covered = String::new();
                for word in &words {
                    if covered.contains(word.as_str()) {
                        continue;
                    }
                    if let Some(fragment) = build_snippet(
                        &content,
                        word,
                        160 / body.fragments.len().max(words.len()).min(4),
                    )
                    .0
                    {
                        covered.push_str(&fragment.to_lowercase());
                        excerpts.push(fragment);
                    }
                }
                terms.extend(words.clone());
                if !message_id.is_empty() {
                    evidence.push(DesktopEvidence {
                        message_id,
                        terms: words,
                        fingerprint: format!("{:x}", Sha256::digest(content.as_bytes())),
                    });
                }
            }
        }
        let snippet = (!excerpts.is_empty()).then(|| excerpts.join(" … "));
        let snippet_highlights = snippet
            .as_ref()
            .map_or_else(Vec::new, |text| highlight_matches(text, &terms));
        Ok(SessionSearchHit {
            session_id: candidate.id.clone(),
            title_highlights: highlight_matches(&title, &snap.plan.terms(title_mask)),
            title,
            agent_dir: metadata_text(session, "agentDir").to_owned(),
            score: body.map_or(0., |b| b.score),
            match_type: if body.is_some() { "content" } else { "title" }.to_owned(),
            snippet,
            snippet_highlights,
            matched_role,
            message_id: evidence.first().map(|e| e.message_id.clone()),
            evidence,
            occurrence_count,
            last_active_at: candidate.last_active_at.clone(),
            source: session["source"].as_str().map(str::to_owned),
            turn_count: session["stats"]["turnCount"].as_u64().map(|v| v as u32),
            session: session.clone(),
        })
    }

    fn read_search_page(
        &self,
        snapshot: &SearchSnapshot,
        data_dir: &Path,
        cursor: usize,
        limit: usize,
    ) -> Result<SessionSearchResult, String> {
        let start = Instant::now();
        snapshot.cancellation.check()?;
        if cursor > snapshot.sessions.len() {
            return Err("Invalid search cursor".to_string());
        }
        // Current visibility can shrink a frozen candidate set, but cannot add
        // new Sessions or replace its ordering dates during paging.
        let current = desktop_metadata(
            data_dir,
            snapshot.tag.as_deref(),
            snapshot.workspaces.as_deref(),
            &snapshot.filters,
        )?;
        let removed_session_ids: Vec<_> = snapshot
            .sessions
            .iter()
            .filter(|s| {
                // A forward-only cursor cannot reinsert a Session it already
                // skipped. Eligibility restoration belongs to the next query.
                if current.get(&s.id).is_none_or(|m| {
                    s.body.is_none() && snapshot.plan.title(metadata_text(m, "title")) == 0
                }) {
                    s.excluded.store(true, Ordering::Relaxed);
                }
                s.excluded.load(Ordering::Relaxed)
            })
            .map(|s| s.id.clone())
            .collect();
        let mut end = cursor;
        let mut page = Vec::new();
        while end < snapshot.sessions.len() && page.len() < limit {
            let session = &snapshot.sessions[end];
            end += 1;
            if session.excluded.load(Ordering::Relaxed) {
                continue;
            }
            if let Some(metadata) = current.get(&session.id) {
                page.push((session, metadata));
            }
        }
        let mut hits = Vec::with_capacity(page.len());
        for (s, metadata) in page {
            snapshot.cancellation.check()?;
            hits.push(self.hit(snapshot, s, metadata, s.body.as_ref(), None)?);
        }
        snapshot.cancellation.check()?;
        Ok(SessionSearchResult {
            query_id: snapshot.query_id.clone(),
            partial: snapshot.partial,
            next_cursor: (end < snapshot.sessions.len()).then_some(end),
            total_count: snapshot.sessions.len() - removed_session_ids.len(),
            removed_session_ids,
            hits,
            query_time_ms: start.elapsed().as_secs_f64() * 1000.0,
        })
    }

    #[cfg(test)]
    pub(super) fn search(
        &self,
        query: &str,
        limit: usize,
        data_dir: &Path,
        tag: Option<&str>,
    ) -> Result<SessionSearchResult, String> {
        let snapshot = self.prepare_search(
            query,
            data_dir,
            tag,
            None,
            &DesktopFilters::default(),
            1,
            Arc::new(Cancellation::default()),
        )?;
        self.read_search_page(&snapshot, data_dir, 0, limit)
    }
}

fn highlight_matches(text: &str, terms: &[String]) -> Vec<[usize; 2]> {
    let mut ranges: Vec<_> = terms
        .iter()
        .flat_map(|term| find_highlights(text, term))
        .collect();
    ranges.sort_unstable();
    let mut merged: Vec<[usize; 2]> = Vec::new();
    for range in ranges {
        if let Some(last) = merged.last_mut() {
            if range[0] <= last[1] {
                last[1] = last[1].max(range[1]);
                continue;
            }
        }
        merged.push(range);
    }
    merged
}

#[cfg(test)]
#[path = "session_query_tests.rs"]
mod tests;
