//! Observe authoritative files written by SessionStore, regardless of which
//! Sidecar or runtime initiated a change. Register before reading the initial
//! state so writes during the scan reach the same event queue.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicU8, Ordering},
    Arc,
};
use std::time::Duration;

use notify_debouncer_full::{
    new_debouncer,
    notify::{RecommendedWatcher, RecursiveMode},
    DebounceEventResult, Debouncer, RecommendedCache,
};

use crate::perf_trace::{elapsed_ms, emit_perf_trace, trace_start, PerfTrace, PerfTraceName};
use crate::{ulog_error, ulog_info, ulog_warn};

use super::session_indexer::{IndexStats, SessionIndex};

/// Sliding-window debounce: every new event resets the timer, and the batch
/// is flushed only after this much quiet time. 5s is a compromise between
/// "user expects search to reflect recent activity" and "don't thrash the
/// index during active typing".
const DEBOUNCE_WINDOW: Duration = Duration::from_secs(5);

type Subscription = (
    Debouncer<RecommendedWatcher, RecommendedCache>,
    std::sync::mpsc::Receiver<DebounceEventResult>,
);

pub(super) fn subscribe(data: &Path) -> Result<Subscription, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    let mut debouncer = new_debouncer(DEBOUNCE_WINDOW, None, tx)
        .map_err(|e| format!("create debouncer failed: {e}"))?;
    for dir in [
        data.join("sessions"),
        data.join("sessions-v2"),
        data.join(crate::session_index::DIRECTORY),
    ] {
        if dir
            .file_name()
            .is_none_or(|s| s != crate::session_index::DIRECTORY)
        {
            std::fs::create_dir_all(&dir).map_err(|e| format!("create {dir:?}: {e}"))?;
        }
        debouncer
            .watch(&dir, RecursiveMode::NonRecursive)
            .map_err(|e| format!("watch {dir:?}: {e}"))?;
    }
    Ok((debouncer, rx))
}

/// Keep the same subscription from before the first read through steady
/// state. Only this thread applies batches, including the startup scans.
pub(super) fn spawn_session_watcher(
    data: PathBuf,
    index: Arc<SessionIndex>,
    readiness: Arc<AtomicU8>,
) {
    let worker_ready = readiness.clone();
    let result = std::thread::Builder::new()
        .name("search-session-watcher".to_string())
        .spawn(move || loop {
            let start = std::time::Instant::now();
            match subscribe(&data) {
                Ok((_debouncer, rx)) => {
                    let _ = finish_startup(&index, &worker_ready, index.reconcile(None), start);
                    watch_batches(&index, &worker_ready, rx);
                    ulog_error!("[search] session watcher disconnected");
                }
                Err(e) => {
                    ulog_error!("[search] session watcher unavailable: {}", e);
                    // Keep validated startup search available even when the
                    // OS has exhausted watch resources.
                    if worker_ready.load(Ordering::Acquire) == 0 {
                        let _ = finish_startup(&index, &worker_ready, index.reconcile(None), start);
                    }
                }
            }
            // As in the sidebar watcher, re-arm only on OS failure. The
            // successful subscription always rechecks the downtime window.
            std::thread::sleep(Duration::from_secs(2));
        });
    if let Err(error) = result {
        readiness.store(2, Ordering::Release);
        ulog_error!("[search] Cannot spawn session watcher: {}", error);
    }
}

fn watch_batches(
    index: &SessionIndex,
    ready: &AtomicU8,
    rx: std::sync::mpsc::Receiver<DebounceEventResult>,
) {
    ulog_info!(
        "[search] session watcher started (debounce={:?})",
        DEBOUNCE_WINDOW
    );
    loop {
        index.prune_searches();
        let result = match rx.recv_timeout(Duration::from_secs(5)) {
            Ok(result) => result,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => Ok(Vec::new()),
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        };
        let started = trace_start();
        let changed = match result {
            Ok(events) if events.is_empty() => Some(HashSet::new()),
            Ok(events) if events.iter().any(|e| e.event.need_rescan()) => None,
            Ok(events) => {
                let paths = events.iter().flat_map(|e| {
                    e.event.paths.iter().filter(move |path| {
                        !crate::session_index::ignore_access(e.event.kind, path)
                    })
                });
                let Some(ids) = changed_files(paths) else {
                    continue;
                };
                Some(ids)
            }
            Err(errors) => {
                for error in errors {
                    ulog_warn!("[search] watcher event error: {}", error);
                }
                None
            }
        };
        if ready.load(Ordering::Acquire) != 1 {
            let _ = finish_startup(index, ready, index.reconcile(None), started);
            continue;
        }
        match index.reconcile(changed.as_ref()) {
            Ok(stats) => {
                let duration = elapsed_ms(started);
                let updated = (stats.rebuilt + stats.updated) as u64;
                if updated == 0 && stats.deleted + stats.errors == 0 && duration < 500.0 {
                    continue;
                }
                emit_perf_trace(
                    PerfTrace::new(PerfTraceName::BackgroundJob, "search_watcher_batch")
                        .duration_ms(duration)
                        .count(updated + stats.deleted as u64)
                        .status(if stats.errors == 0 { "ok" } else { "error" })
                        .detail("changed", updated)
                        .detail("deleted", stats.deleted)
                        .detail("errors", stats.errors),
                );
            }
            Err(error) => {
                // The failed tick may be the only notification for
                // a changed file. Revalidate all rows on recovery.
                ready.store(2, Ordering::Release);
                ulog_warn!("[search] watcher batch failed: {}", error);
            }
        }
    }
}

/// Changes to already scanned rows may still be inside the OS or the 5s
/// debounce window. Recheck authoritative bytes before opening the gate.
/// Events queued during either pass are subsequently applied idempotently.
pub(super) fn finish_startup(
    index: &SessionIndex,
    readiness: &AtomicU8,
    baseline: Result<IndexStats, String>,
    start: std::time::Instant,
) -> Result<usize, String> {
    let result = baseline.and_then(|first| {
        let last = index.reconcile(None)?;
        Ok(first.rebuilt + last.rebuilt)
    });
    match &result {
        Ok(count) => {
            readiness.store(1, Ordering::Release);
            ulog_info!(
                "[search] Background indexing complete: {} sessions rebuilt in {:.3}s",
                count,
                start.elapsed().as_secs_f64()
            );
        }
        Err(error) => {
            readiness.store(2, Ordering::Release);
            ulog_error!("[search] Background indexing failed: {}", error);
        }
    }
    result
}

// Use final authority state for delete/rename sequences. A metadata-only
// event still requires reconciliation, even with no touched session files.
fn changed_files<'a>(paths: impl Iterator<Item = &'a PathBuf>) -> Option<HashSet<String>> {
    let mut changed = HashSet::new();
    let mut metadata = false;
    for path in paths {
        match classify_path(path) {
            Classified::SessionFile(id) => {
                changed.insert(id);
            }
            Classified::Metadata => metadata = true,
            Classified::Other => {}
        }
    }
    (metadata || !changed.is_empty()).then_some(changed)
}

/// Result of classifying a path reported by the watcher. We only react to
/// two shapes; everything else is ignored (config.json, cron files, etc).
enum Classified {
    /// A per-session JSONL file: `.../sessions/<id>.jsonl`.
    SessionFile(String),
    /// SQLite database or its write-ahead log.
    Metadata,
    /// Not our concern.
    Other,
}

/// Match a path by structure instead of absolute equality so platform
/// peculiarities (APFS firmlinks, symlink resolution, trailing slashes)
/// cannot cause silent misses.
fn classify_path(path: &Path) -> Classified {
    let file_name = match path.file_name().and_then(|n| n.to_str()) {
        Some(n) => n,
        None => return Classified::Other,
    };

    if crate::session_index::is_index_file(path) {
        return Classified::Metadata;
    }

    // A legacy .json file also conflicts with a V2 binding.
    let parent = path
        .parent()
        .and_then(Path::file_name)
        .and_then(|n| n.to_str());
    let id = match parent {
        Some("sessions") => file_name
            .strip_suffix(".jsonl")
            .or_else(|| file_name.strip_suffix(".json")),
        Some("sessions-v2") => file_name.strip_suffix(".jsonl"),
        _ => None,
    };
    if let Some(id) = id.filter(|id| crate::session_transcript::is_valid_session_id(id)) {
        return Classified::SessionFile(id.to_string());
    }

    Classified::Other
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_both_formats_but_not_candidates_or_path_escapes() {
        for directory in ["sessions", "sessions-v2"] {
            assert!(
                matches!(classify_path(Path::new(&format!("/System/Volumes/Data/home/.myagents/{directory}/abc-123.jsonl"))), Classified::SessionFile(id) if id == "abc-123")
            );
        }
        for path in [
            "/data/sessions-v2/abc.jsonl.tmp",
            "/data/sessions-v2/.candidate.jsonl",
            "/data/sessions-v2/nested/abc.jsonl",
            "/data/other/abc.jsonl",
        ] {
            assert!(
                matches!(classify_path(Path::new(path)), Classified::Other),
                "{path}"
            );
        }
    }

    #[test]
    fn ignores_index_reads_but_keeps_write_notifications() {
        use crate::session_index::ignore_access;
        use notify_debouncer_full::notify::{
            event::{AccessKind, AccessMode, ModifyKind},
            EventKind,
        };
        let body = Path::new("sessions/a.jsonl");
        let wal = Path::new("sessions.sqlite/index.db-wal");
        for path in [body, wal] {
            for access in [
                AccessKind::Open(AccessMode::Any),
                AccessKind::Read,
                AccessKind::Close(AccessMode::Read),
            ] {
                assert!(ignore_access(EventKind::Access(access), path));
            }
            assert!(!ignore_access(EventKind::Modify(ModifyKind::Any), path));
        }
        let close = EventKind::Access(AccessKind::Close(AccessMode::Write));
        assert!(ignore_access(close, wal));
        assert!(ignore_access(close, Path::new("sessions.sqlite/index.db")));
        assert!(!ignore_access(close, body));
    }

    #[test]
    fn metadata_alone_requests_a_diff_and_file_events_coalesce() {
        let paths = [
            PathBuf::from("/data/sessions.sqlite/index.db-wal"),
            PathBuf::from("/data/sessions-v2/a.jsonl"),
            PathBuf::from("/data/sessions/a.jsonl"),
        ];
        assert_eq!(changed_files(paths[..1].iter()), Some(HashSet::new()));
        assert_eq!(
            changed_files(paths.iter()),
            Some(HashSet::from(["a".to_string()]))
        );
    }

    #[test]
    fn queued_legacy_replacement_and_metadata_repair_use_the_final_authority() {
        use notify_debouncer_full::notify::Event;
        use serde_json::json;
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let files = data.join("sessions");
        std::fs::create_dir(&files).unwrap();
        let path = files.join("legacy.jsonl");
        let metadata = data.join("sessions.sqlite/index.db-wal");
        let write_meta = |title: &str| {
            crate::session_index::seed(
                data,
                &json!([{"id":"legacy","title":title,"agentDir":"/workspace"}]),
            );
        };
        let message = |text: &str| json!({"id":"1","role":"user","content":text}).to_string();
        write_meta("beforetitle");
        std::fs::write(&path, message("bodybefore")).unwrap();
        let index = SessionIndex::new(data.join("index"), data.to_owned()).unwrap();
        let ready = AtomicU8::new(0);
        finish_startup(&index, &ready, index.reconcile(None), trace_start()).unwrap();
        assert_eq!(index.search("bodybefore", 20).unwrap().total_count, 1);

        let tick = |paths: Vec<PathBuf>| {
            let (tx, rx) = std::sync::mpsc::channel();
            let events = paths
                .into_iter()
                .map(|p| {
                    notify_debouncer_full::DebouncedEvent::new(
                        Event::default().add_path(p),
                        trace_start(),
                    )
                })
                .collect();
            tx.send(Ok(events)).unwrap();
            drop(tx);
            watch_batches(&index, &ready, rx);
        };
        // A queued remove and create for the same path can arrive after
        // verification. A same-length replacement must win.
        std::fs::write(&path, message("bodynewest")).unwrap();
        tick(vec![path.clone(), path.clone()]);
        assert_eq!(index.search("bodybefore", 20).unwrap().total_count, 0);
        assert_eq!(index.search("bodynewest", 20).unwrap().total_count, 1);
        let identity = data.join("sessions.sqlite/identity");
        let valid = std::fs::read(&identity).unwrap();
        std::fs::write(&identity, "invalid").unwrap();
        std::fs::write(&path, message("afterfailure")).unwrap();
        tick(vec![path]);
        assert_eq!(ready.load(Ordering::Acquire), 2);
        std::fs::write(&identity, valid).unwrap();
        write_meta("beforetitle");
        tick(vec![metadata.clone()]);
        assert_eq!(ready.load(Ordering::Acquire), 1);
        assert_eq!(index.search("afterfailure", 20).unwrap().total_count, 1);
        write_meta("aftertitle");
        tick(vec![metadata]);
        assert_eq!(index.search("beforetitle", 20).unwrap().total_count, 0);
        assert_eq!(index.search("aftertitle", 20).unwrap().total_count, 1);
        assert_eq!(index.doc_count().unwrap(), 2);
    }
}
