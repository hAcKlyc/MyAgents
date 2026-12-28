use super::*;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

/// Opt-in, synthetic data only: each input directory contains sessions.sqlite,
/// sessions/ and sessions-v2/ with one 10 or 100 MiB conversation named bench.
#[test]
#[ignore = "Requires MYAGENTS_TRANSCRIPT_INDEX_BENCH_DIR synthetic v1/v2 fixtures"]
fn benchmark_v1_v2_indexing() {
    let root = std::env::var("MYAGENTS_TRANSCRIPT_INDEX_BENCH_DIR")
        .expect("synthetic fixture directory required");
    for mib in [10, 100] {
        for version in [1, 2] {
            let data = Path::new(&root)
                .join(format!("v{version}-{mib}"))
                .join(".myagents");
            let mut full_ms = Vec::new();
            let mut unchanged_ms = Vec::new();
            for _ in 0..3 {
                let temp = tempfile::tempdir().unwrap();
                let index = SessionIndex::new(temp.path().join("index"), data.clone()).unwrap();
                let start = std::time::Instant::now();
                index.reconcile(None).unwrap();
                full_ms.push(start.elapsed().as_secs_f64() * 1000.0);
                let result = index.search("recovery", 10).unwrap();
                if version == 1 {
                    assert_eq!(result.total_count, 0);
                } else {
                    assert_eq!(result.total_count, 1);
                    assert_eq!(result.hits[0].session_id, "bench");
                }
                let start = std::time::Instant::now();
                assert_eq!(index.reindex_one("bench").errors, 0);
                unchanged_ms.push(start.elapsed().as_secs_f64() * 1000.0);
            }
            eprintln!("Session index V{version} {mib} MiB: full_ms={full_ms:?}, unchanged_ms={unchanged_ms:?}");
        }
    }
}

fn batch(revision: u64, operations: Value) -> String {
    let body = json!({"id":format!("batch-{revision}"),"mode":"delta","fromRevision":revision,"revision":revision,"operations":operations}).to_string();
    format!(
        "{{\"batch\":{body},\"checksum\":\"{:x}\"}}\n",
        Sha256::digest(body.as_bytes())
    )
}

fn initial(id: &str, generation: &str, content: &str) -> String {
    let header = json!({"kind":"session-transcript","version":2,"sessionId":id,"generation":generation,"baseRevision":0,"baseline":false});
    format!(
        "{header}\n{}",
        batch(
            1,
            json!([
                {"kind":"message-create","message":{"id":"1","role":"assistant","timestamp":"2026-09-12T00:00:00Z","content":[{"id":"text","type":"text","text":content}]}}
            ])
        )
    )
}

fn setup() -> (tempfile::TempDir, SessionIndex, Vec<Value>) {
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir(dir.path().join("sessions")).unwrap();
    fs::create_dir(dir.path().join("sessions-v2")).unwrap();
    let metadata = vec![
        json!({"id":"first","transcriptFormat":2,"title":"firsttitle","agentDir":"/workspace","lastActiveAt":"2026-09-12T00:00:00Z"}),
        json!({"id":"second","transcriptFormat":2,"title":"secondtitle","agentDir":"/workspace","lastActiveAt":"2026-09-12T00:00:00Z"}),
    ];
    crate::session_index::seed(&dir.path(), &json!(metadata));
    fs::write(
        dir.path().join("sessions-v2/first.jsonl"),
        initial("first", "g1", "originalunique"),
    )
    .unwrap();
    fs::write(
        dir.path().join("sessions-v2/second.jsonl"),
        initial("second", "g1", "originalunique"),
    )
    .unwrap();
    let index = SessionIndex::new(dir.path().join("index"), dir.path().to_path_buf()).unwrap();
    index.reconcile(None).unwrap();
    (dir, index, metadata)
}

#[test]
fn desktop_empty_and_legacy_only_profiles_wait_for_v2_activation_silently() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path();
    crate::session_index::seed(data, &json!([]));
    let index = SessionIndex::new(data.join("index"), data.to_owned()).unwrap();
    index.reconcile(None).unwrap();
    let empty = index.search("legacyunique", 10).unwrap();
    assert_eq!(empty.total_count, 0);
    assert!(!empty.partial);

    fs::create_dir(data.join("sessions")).unwrap();
    let legacy = data.join("sessions/first.jsonl");
    let original = "{\"id\":\"1\",\"role\":\"user\",\"content\":\"legacyunique\"}\n";
    fs::write(&legacy, original).unwrap();
    let mut rows = json!([{"id":"first","title":"legacyunique","agentDir":"/workspace"}]);
    crate::session_index::seed(data, &rows);
    index.reconcile(Some(&HashSet::new())).unwrap();
    let skipped = index.search("legacyunique", 10).unwrap();
    assert_eq!(skipped.total_count, 0);
    assert!(!skipped.partial);
    let path = data.join("sessions-v2/first.jsonl");
    assert!(!path.exists());

    fs::create_dir_all(data.join("sessions-v2")).unwrap();
    fs::write(&path, initial("first", "g1", "activatedunique")).unwrap();
    rows[0]["transcriptFormat"] = json!(2);
    crate::session_index::seed(data, &rows);
    assert_eq!(index.reconcile(Some(&HashSet::new())).unwrap().rebuilt, 1);
    let activated = index.search("activatedunique", 10).unwrap();
    assert_eq!(activated.total_count, 1);
    assert!(!activated.partial);
    assert_eq!(fs::read_to_string(legacy).unwrap(), original);
}

#[test]
fn missing_v2_at_startup_is_retried_on_change_not_idle_ticks() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path();
    fs::create_dir(data.join("sessions-v2")).unwrap();
    let rows = json!([{"id":"first","transcriptFormat":2,"agentDir":"/workspace"}]);
    crate::session_index::seed(data, &rows);
    let index = SessionIndex::new(data.join("index"), data.to_owned()).unwrap();
    assert_eq!(index.reconcile(None).unwrap().errors, 1);
    assert_eq!(index.reconcile(Some(&HashSet::new())).unwrap().errors, 0);
    assert!(!index.search("restoredunique", 10).unwrap().partial);
    fs::write(
        data.join("sessions-v2/first.jsonl"),
        initial("first", "g1", "restoredunique"),
    )
    .unwrap();
    crate::session_index::seed(data, &rows);
    assert_eq!(index.reconcile(Some(&HashSet::new())).unwrap().rebuilt, 1);
    assert_eq!(index.search("restoredunique", 10).unwrap().total_count, 1);
}

#[test]
fn v2_updates_original_message_without_deleting_other_session_and_removes_old_title() {
    let (dir, index, mut metadata) = setup();
    let path = dir.path().join("sessions-v2/first.jsonl");
    let mut wire = fs::read_to_string(&path).unwrap();
    wire.push_str(&batch(2, json!([{"kind":"text-append","messageId":"1","blockId":"text","field":"text","offset":14,"text":" appendedunique"}])));
    fs::write(&path, &wire).unwrap();
    assert_eq!(index.reindex_one("first").updated, 1);
    assert_eq!(
        index.search("appendedunique", 10).unwrap().hits[0].session_id,
        "first"
    );
    assert_eq!(index.search("originalunique", 10).unwrap().total_count, 2);
    wire.push_str(&batch(3, json!([{"kind":"content-confirm","messageId":"1","content":[{"id":"text","type":"text","text":"confirmedunique"}]}])));
    fs::write(&path, &wire).unwrap();
    assert_eq!(index.reindex_one("first").updated, 1);
    assert_eq!(index.search("appendedunique", 10).unwrap().total_count, 0);
    let original = index.search("originalunique", 10).unwrap();
    assert_eq!(original.total_count, 1);
    assert_eq!(original.hits[0].session_id, "second");
    assert_eq!(index.search("confirmedunique", 10).unwrap().total_count, 1);
    metadata[0]["title"] = json!("renamedtitleunique");
    crate::session_index::seed(&dir.path(), &json!(metadata));
    assert_eq!(index.reindex_one("first").errors, 0);
    assert_eq!(index.search("firsttitle", 10).unwrap().total_count, 0);
    assert_eq!(
        index.search("renamedtitleunique", 10).unwrap().total_count,
        1
    );
    wire.push_str(&batch(
        4,
        json!([{"kind":"messages-remove","messageIds":["1"]}]),
    ));
    fs::write(&path, &wire).unwrap();
    assert_eq!(index.reindex_one("first").errors, 0);
    assert_eq!(index.search("confirmedunique", 10).unwrap().total_count, 0);
    assert_eq!(
        index.search("originalunique", 10).unwrap().hits[0].session_id,
        "second"
    );
}

#[test]
fn v2_repaired_tail_and_larger_or_same_size_generation_replacement_rebuild() {
    let (dir, index, _) = setup();
    let path = dir.path().join("sessions-v2/first.jsonl");
    let prefix = fs::read_to_string(&path).unwrap();
    let delta = batch(
        2,
        json!([{"kind":"text-append","messageId":"1","blockId":"text","field":"text","offset":14,"text":" repairedunique"}]),
    );
    fs::write(&path, format!("{}{}", prefix, &delta[..delta.len() - 4])).unwrap();
    assert_eq!(index.reindex_one("first").errors, 0);
    let readable = index.search("originalunique", 10).unwrap();
    assert_eq!(readable.total_count, 2);
    assert!(!readable.partial);
    assert_eq!(index.search("repairedunique", 10).unwrap().total_count, 0);
    fs::write(&path, format!("{prefix}{delta}")).unwrap();
    assert_eq!(index.reindex_one("first").errors, 0);
    assert_eq!(index.search("repairedunique", 10).unwrap().total_count, 1);
    let longer = initial("first", "g2", &"replacementunique ".repeat(80));
    fs::write(&path, &longer).unwrap();
    assert_eq!(index.reindex_one("first").errors, 0);
    assert_eq!(index.search("repairedunique", 10).unwrap().total_count, 0);
    assert_eq!(
        index.search("replacementunique", 10).unwrap().total_count,
        1
    );
    // Identical length, entirely different generation and searchable content.
    let same_size = initial("first", "g3", &"samecontentunique ".repeat(80));
    assert_eq!(same_size.len(), longer.len());
    fs::write(&path, same_size).unwrap();
    assert_eq!(index.reindex_one("first").errors, 0);
    assert_eq!(
        index.search("replacementunique", 10).unwrap().total_count,
        0
    );
    assert_eq!(
        index.search("samecontentunique", 10).unwrap().total_count,
        1
    );
}

#[test]
fn v2_startup_reconciles_offline_changes_and_invalid_files_never_use_legacy() {
    let (dir, index, _) = setup();
    let path = dir.path().join("sessions-v2/first.jsonl");
    drop(index);
    fs::write(&path, initial("first", "g2", "offlineunique")).unwrap();
    let index = SessionIndex::new(dir.path().join("index"), dir.path().to_path_buf()).unwrap();
    index.reconcile(None).unwrap();
    assert_eq!(index.search("offlineunique", 10).unwrap().total_count, 1);
    fs::write(
        dir.path().join("sessions/first.jsonl"),
        "{\"id\":\"1\",\"role\":\"user\",\"content\":\"legacyunique\"}\n",
    )
    .unwrap();
    fs::write(&path, "invalid header\n").unwrap();
    let failed = index.reindex_one("first");
    assert_eq!((failed.errors, failed.deleted), (1, 1));
    let healthy = index.search("originalunique", 10).unwrap();
    assert_eq!(healthy.total_count, 1);
    assert!(!healthy.partial);
    // Neither the watcher's idle tick nor an unrelated file event should
    // replay the failed source. A new event for this file must still work.
    assert_eq!(index.reconcile(Some(&HashSet::new())).unwrap().errors, 0);
    assert_eq!(index.reindex_one("second").errors, 0);
    assert_eq!(index.search("offlineunique", 10).unwrap().total_count, 0);
    assert_eq!(index.search("legacyunique", 10).unwrap().total_count, 0);
    fs::write(&path, initial("first", "g3", "versionedunique")).unwrap();
    assert_eq!(index.reindex_one("first").errors, 0);
    assert_eq!(index.search("legacyunique", 10).unwrap().total_count, 0);
    assert_eq!(index.search("versionedunique", 10).unwrap().total_count, 1);
}

/// Reopen the same derived index twice. Measure through the first successful
/// body query, including index open, without any renderer polling delay.
#[tokio::test]
#[ignore = "Synthetic 350-session startup benchmark"]
async fn benchmark_session_startup() {
    const CHILD_ROOT: &str = "MYAGENTS_SYNTHETIC_SEARCH_REOPEN";
    if let Some(root) = std::env::var_os(CHILD_ROOT) {
        // Independent process with a cold jieba dictionary and the real
        // watcher registration, readiness gate and asynchronous first page.
        use super::super::{watcher, SearchEngine};
        let data = PathBuf::from(root);
        assert!(data.join("sessions-v2/bench-349.jsonl").is_file());
        let start = std::time::Instant::now();
        let engine = SearchEngine::new(data.clone()).unwrap();
        let _subscription = watcher::subscribe(&data).unwrap();
        let index = &engine.session_index;
        let rebuilt = watcher::finish_startup(
            index,
            &engine.session_readiness,
            index.reconcile(None),
            start,
        )
        .unwrap();
        let ready = start.elapsed();
        let result = engine
            .search_sessions("main", request("needle349", 1))
            .await
            .unwrap();
        let first = start.elapsed();
        assert_eq!(rebuilt, 0);
        assert_eq!(result.total_count, 1);
        assert_eq!(result.hits[0].session_id, "bench-349");
        eprintln!("fresh process unchanged: ready={ready:?} first={first:?} rebuilt={rebuilt}");
        return;
    }
    let root = tempfile::tempdir().unwrap();
    let data = root.path();
    let v2 = data.join("sessions-v2");
    fs::create_dir(data.join("sessions")).unwrap();
    fs::create_dir(&v2).unwrap();
    let mut metadata = Vec::new();
    let mut bytes = 0;
    for i in 0..350 {
        let id = format!("bench-{i}");
        metadata.push(json!({"id":id,"title":format!("Session {i}"),"agentDir":"/workspace","transcriptFormat":2,"lastActiveAt":"2026-09-12T00:00:00Z","stats":{"messageCount":10}}));
        let mut wire = initial(&id, "g1", &format!("needle{i}"));
        for n in 2..=10 {
            wire.push_str(&batch(
                n,
                json!([{"kind":"message-create","message":{
                    "id":n.to_string(),"role":"user","timestamp":"2026-09-12T00:00:00Z",
                    "content":"查找项目历史记录 and verify the most recent conversation changes."
                }}]),
            ));
        }
        bytes += wire.len();
        fs::write(v2.join(format!("{id}.jsonl")), wire).unwrap();
    }
    crate::session_index::seed(data, &json!(metadata));
    for phase in ["initial", "unchanged", "changed"] {
        if phase == "changed" {
            use std::io::Write;
            let mut file0 = fs::OpenOptions::new()
                .append(true)
                .open(v2.join("bench-0.jsonl"))
                .unwrap();
            file0
                .write_all(message_batch(11, "newappend").as_bytes())
                .unwrap();
            fs::write(
                v2.join("bench-1.jsonl"),
                initial("bench-1", "g2", "replacement"),
            )
            .unwrap();
            metadata[2]["title"] = json!("renamedtitle");
            crate::session_index::seed(data, &json!(metadata));
        }
        let start = std::time::Instant::now();
        let index = SessionIndex::new(data.join("search_index/sessions"), data.to_owned()).unwrap();
        let opened = start.elapsed();
        let readiness = std::sync::atomic::AtomicU8::new(0);
        let rebuilt =
            super::super::watcher::finish_startup(&index, &readiness, index.reconcile(None), start)
                .unwrap();
        let ready = start.elapsed();
        let result = index.search("needle349", 20).unwrap();
        let first = start.elapsed();
        assert_eq!(result.total_count, 1);
        assert_eq!(result.hits[0].session_id, "bench-349");
        eprintln!("startup {phase}: bytes={bytes} open={opened:?} scan={:?} first={first:?} rebuilt={rebuilt}", ready-opened);
        assert_eq!(
            rebuilt,
            match phase {
                "initial" => 350,
                "unchanged" => 0,
                _ => 3,
            }
        );
        if phase == "unchanged" {
            drop(index);
            let status = crate::process_cmd::new(std::env::current_exe().unwrap())
                .args(["--ignored", "--nocapture", "benchmark_session_startup"])
                .env(CHILD_ROOT, data)
                .status()
                .unwrap();
            assert!(status.success());
        } else if phase == "changed" {
            for term in ["newappend", "replacement", "renamedtitle"] {
                assert_eq!(index.search(term, 20).unwrap().total_count, 1, "{term}");
            }
            assert_eq!(index.search("needle1", 20).unwrap().total_count, 0);
        }
    }
}

fn message_batch(revision: u64, text: &str) -> String {
    batch(
        revision,
        json!([{"kind":"message-create","message":{
            "id":revision.to_string(), "role":"user","timestamp":"2026-09-12T00:00:00Z","content":text
        }}]),
    )
}

fn request(term: &str, generation: u64) -> super::super::SessionSearchRequest {
    super::super::SessionSearchRequest {
        consumer_id: "overlay".into(),
        generation,
        query: term.into(),
        tag: None,
        workspaces: vec!["/workspace".into()],
        filters: Default::default(),
    }
}

#[tokio::test]
async fn startup_rechecks_scanned_rows_before_ready_without_waiting_for_debounce() {
    use super::super::{watcher, SearchEngine};
    use std::io::Write;
    use std::sync::atomic::Ordering;
    let root = tempfile::tempdir().unwrap();
    let data = root.path();
    crate::session_index::seed(data, &json!([]));
    let engine = SearchEngine::new(data.to_owned()).unwrap();
    let index = &engine.session_index;
    let start = std::time::Instant::now();
    let _subscription = watcher::subscribe(data).unwrap();
    let v2 = data.join("sessions-v2");
    let ids = ["append", "rename", "replace", "remove", "last"];
    let rows: Vec<_> = ids.iter().map(|id| {
        fs::write(v2.join(format!("{id}.jsonl")), initial(id, "g1", &format!("{id}body"))).unwrap();
        json!({"id":id,"title":format!("{id}title"),"agentDir":"/workspace","transcriptFormat":2})
    }).collect();
    crate::session_index::seed(data, &json!(rows));

    // Interleave a real writer *after* four rows have been indexed but
    // before the last one is read. No sleeps or OS delivery assumptions.
    let baseline = {
        let state = index.state.read().unwrap();
        let state = state.as_ref().unwrap();
        let mut writer = state.writer.lock().unwrap();
        let mut cursors = state.transcripts.lock().unwrap();
        let scan = rows.iter().inspect(|row| {
            if row["id"] != "last" { return; }
            std::thread::scope(|scope| {
                scope.spawn(|| {
                    fs::OpenOptions::new().append(true).open(v2.join("append.jsonl")).unwrap()
                        .write_all(message_batch(2, "duringstartup").as_bytes()).unwrap();
                    let mut next = rows.clone();
                    next[1]["title"] = json!("brandnewtitle");
                    next.remove(3); // metadata deleted, old file still present
                    fs::write(v2.join("candidate.tmp"), initial("replace","g2","changedbody")).unwrap();
                    fs::rename(v2.join("candidate.tmp"), v2.join("replace.jsonl")).unwrap();
                    fs::write(v2.join("born.jsonl"), initial("born","g1","newbornbody")).unwrap();
                    next.push(json!({"id":"born","title":"born","transcriptFormat":2,"agentDir":"/workspace"}));
                    crate::session_index::seed(data, &json!(next));
                });
            });
        });
        state.apply_batch(data, scan, None, None, &mut writer, &mut cursors)
    };
    assert_eq!(baseline.as_ref().unwrap().rebuilt, 5);
    assert_eq!(index.search("duringstartup", 10).unwrap().total_count, 0);
    assert!(engine
        .search_sessions("main", request("replacebody", 1))
        .await
        .unwrap_err()
        .contains("[search-indexing]"));
    watcher::finish_startup(index, &engine.session_readiness, baseline, start).unwrap();
    assert_eq!(engine.session_readiness.load(Ordering::Acquire), 1);
    for (n, term) in [
        "duringstartup",
        "brandnewtitle",
        "changedbody",
        "newbornbody",
    ]
    .iter()
    .enumerate()
    {
        let result = engine
            .search_sessions("main", request(term, n as u64 + 2))
            .await
            .unwrap();
        assert_eq!(result.total_count, 1, "{term}");
    }
    for term in ["renametitle", "replacebody", "removebody"] {
        assert_eq!(index.search(term, 10).unwrap().total_count, 0, "{term}");
    }
    // Replaying the queued notifications must not re-add or delete anything.
    let replay = index
        .reconcile(Some(
            &ids.into_iter().chain(["born"]).map(str::to_owned).collect(),
        ))
        .unwrap();
    assert_eq!(
        replay.rebuilt + replay.updated + replay.deleted + replay.errors,
        0
    );
    assert_eq!(index.doc_count().unwrap(), 11);
}

#[test]
fn restart_verifies_middle_batches_even_with_same_header_tail_revision_size_and_mtime() {
    let (dir, index, _) = setup();
    let data = dir.path();
    let path = data.join("sessions-v2/first.jsonl");
    let wire = |middle: &str| {
        format!(
            "{}{}{}",
            initial("first", "g1", "stable"),
            message_batch(2, middle),
            message_batch(3, "unchangedend")
        )
    };
    let before = wire("oldmiddle");
    let after = wire("newmiddle");
    assert_eq!(before.len(), after.len());
    fs::write(&path, &before).unwrap();
    let mtime = path.metadata().unwrap().modified().unwrap();
    assert_eq!(index.reconcile(None).unwrap().rebuilt, 1);
    let commit = fs::read(data.join("index/meta.json")).unwrap();
    drop(index);

    let index = SessionIndex::new(data.join("index"), data.to_owned()).unwrap();
    assert_eq!(index.reconcile(None).unwrap().rebuilt, 0);
    assert_eq!(fs::read(data.join("index/meta.json")).unwrap(), commit);
    drop(index);
    fs::write(&path, &after).unwrap();
    fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(mtime)
        .unwrap();
    let index = SessionIndex::new(data.join("index"), data.to_owned()).unwrap();
    assert_eq!(index.reconcile(None).unwrap().rebuilt, 1);
    assert_eq!(index.search("oldmiddle", 20).unwrap().total_count, 0);
    assert_eq!(index.search("newmiddle", 20).unwrap().total_count, 1);
    // Same prefix length, last batch and generation, now with a cached cursor.
    fs::write(&path, format!("{before}{}", message_batch(4, "extra"))).unwrap();
    let stats = index.reconcile(None).unwrap();
    assert_eq!(stats.rebuilt, 1);
    assert_eq!(index.search("oldmiddle", 20).unwrap().total_count, 1);
    assert_eq!(index.search("newmiddle", 20).unwrap().total_count, 0);
    assert_eq!(index.search("extra", 20).unwrap().total_count, 1);
}

#[test]
fn restart_handles_truncation_broken_tail_repair_and_visibility() {
    let (dir, index, mut metadata) = setup();
    let data = dir.path();
    let path = data.join("sessions-v2/first.jsonl");
    let prefix = fs::read_to_string(&path).unwrap();
    let delta = message_batch(2, "tailneedle");
    let good = format!("{prefix}{delta}");
    let bad = good.replace("tailneedle", "badcontent");
    assert_eq!(good.len(), bad.len());
    drop(index);
    for (text, expected) in [(&good, 1), (&bad, 0), (&good, 1), (&prefix, 0)] {
        fs::write(&path, text).unwrap();
        let next = SessionIndex::new(data.join("index"), data.to_owned()).unwrap();
        assert_eq!(next.reconcile(None).unwrap().rebuilt, 1);
        assert_eq!(next.search("tailneedle", 10).unwrap().total_count, expected);
        assert_eq!(next.search("badcontent", 10).unwrap().total_count, 0);
        assert_eq!(next.search("originalunique", 10).unwrap().total_count, 2);
        assert_eq!(fs::read_to_string(&path).unwrap(), *text);
    }
    metadata[0]["materializationState"] = json!("prepared");
    crate::session_index::seed(&data, &json!(metadata));
    let index = SessionIndex::new(data.join("index"), data.to_owned()).unwrap();
    assert_eq!(index.reconcile(None).unwrap().deleted, 1);
    assert_eq!(index.doc_count().unwrap(), 2);
    metadata[0]
        .as_object_mut()
        .unwrap()
        .remove("materializationState");
    crate::session_index::seed(&data, &json!(metadata));
    assert_eq!(index.reconcile(Some(&HashSet::new())).unwrap().rebuilt, 1);
    assert_eq!(index.doc_count().unwrap(), 4);
}

#[test]
fn missing_or_damaged_fingerprints_force_rebuild_without_duplicate_docs() {
    let (dir, index, _) = setup();
    let data = dir.path();
    drop(index);
    let meta_path = data.join("index/meta.json");
    for payload in [None, Some("sessions-v1:wrong:{}")] {
        let mut meta: Value = serde_json::from_slice(&fs::read(&meta_path).unwrap()).unwrap();
        meta["payload"] = json!(payload);
        fs::write(&meta_path, serde_json::to_vec(&meta).unwrap()).unwrap();
        let index = SessionIndex::new(data.join("index"), data.to_owned()).unwrap();
        assert!(index.search("originalunique", 20).unwrap().partial);
        assert_eq!(index.reconcile(None).unwrap().rebuilt, 2);
        assert_eq!(index.doc_count().unwrap(), 4);
        let recovered = index.search("originalunique", 20).unwrap();
        assert_eq!(recovered.total_count, 2);
        assert!(!recovered.partial);
    }
}
