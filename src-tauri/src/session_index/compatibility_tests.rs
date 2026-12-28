use super::*;
use serde_json::json;

fn start(root: &Path) {
    initialize(root, || Ok(true)).unwrap();
}
fn rev(root: &Path) -> i64 {
    open(root)
        .unwrap()
        .query_row("SELECT seq FROM catalog", [], |row| row.get(0))
        .unwrap()
}
fn legacy_row(id: &str) -> Value {
    json!({"id":id,"agentDir":"/w","title":id})
}
fn body(root: &Path, id: &str) {
    fs::create_dir_all(root.join("sessions")).unwrap();
    fs::write(
        root.join(format!("sessions/{id}.jsonl")),
        r#"{"role":"user","content":"test"}"#,
    )
    .unwrap();
}
fn replace(root: &Path, rows: Value) {
    let mut tmp = tempfile::NamedTempFile::new_in(root).unwrap();
    write!(tmp, "{rows}").unwrap();
    tmp.persist(root.join(LEGACY)).unwrap();
}
fn ids(root: &Path) -> Vec<String> {
    let raw = fs::read(root.join(LEGACY)).unwrap();
    serde_json::from_slice::<Vec<Value>>(&raw)
        .unwrap()
        .into_iter()
        .map(|v| v["id"].as_str().unwrap().to_owned())
        .collect()
}
fn exec(root: &Path, sql: &str) {
    open(root).unwrap().execute_batch(sql).unwrap();
}
fn add(root: &Path, id: &str) {
    let mut db = open(root).unwrap();
    let tx = db.transaction().unwrap();
    tx.execute("UPDATE catalog SET seq=seq+1", []).unwrap();
    tx.execute(
        "INSERT INTO sessions SELECT ?1,?2,seq FROM catalog",
        params![id, legacy_row(id).to_string()],
    )
    .unwrap();
    tx.commit().unwrap();
}

#[test]
fn first_snapshot_and_clean_startup_do_not_rewrite_history() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    start(root);
    let observer = open(root).unwrap();
    assert!(needs_first_snapshot(&observer));
    add(root, "A");
    publish(root).unwrap();
    assert!(!needs_first_snapshot(&observer));
    assert_eq!(ids(root), ["A"]);
    add(root, "B");
    assert_eq!(ids(root), ["A"]);
    let old = rev(root);
    publish(root).unwrap();
    assert_eq!(ids(root), ["A", "B"]);
    initialize(root, || panic!("no process scan on clean startup")).unwrap();
    assert_eq!(rev(root), old);
    assert_eq!(fs::read(root.join(ARCHIVE)).unwrap(), b"[]");
    assert_eq!(
        fs::read(root.join(DIRECTORY).join("original.json")).unwrap(),
        b"[]"
    );
    // Replacing the array byte-for-byte only refreshes the stamp. A missing
    // transcript does not trigger reparsing or reimport in this path.
    replace(root, json!([legacy_row("A"), legacy_row("B")]));
    let mut progress = Vec::new();
    activate(root, |_| Ok(true), &mut |p| progress.push(p)).unwrap();
    assert_eq!(progress, vec![1]);
    initialize(root, || panic!("digest match must refresh the stamp")).unwrap();
    assert_eq!(rev(root), old);
}

#[test]
fn old_writer_finishing_during_startup_is_imported_before_restore() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    start(root);
    let lock = root.join("sessions.lock");
    fs::create_dir(&lock).unwrap();
    activate(
        root,
        |first| {
            if first {
                body(root, "A");
                replace(root, json!([legacy_row("A")]));
                fs::remove_dir(&lock)?;
            }
            Ok(!first)
        },
        &mut |_| {},
    )
    .unwrap();
    assert!(one(root, "A").unwrap().is_some());
    assert_eq!(rev(root), 1);
}

#[test]
fn legacy_edit_between_directory_commit_and_activation_is_not_lost() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let original = json!([legacy_row("A")]).to_string();
    let active = root.join(DIRECTORY);
    fs::create_dir(&active).unwrap();
    build(root, &active, Some(original.as_bytes()), &mut |_| {}).unwrap();
    body(root, "B");
    replace(root, json!([legacy_row("A"), legacy_row("B")]));
    start(root);
    assert!(one(root, "B").unwrap().is_some());
    assert_eq!(fs::read(root.join(ARCHIVE)).unwrap(), original.as_bytes());
    publish(root).unwrap();
    assert_eq!(ids(root), ["A", "B"]);
}

#[test]
fn existing_database_seeds_from_live_rows_and_finishes_pending_cleanup() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    replace(root, json!([legacy_row("gone")]));
    start(root);
    add(root, "live");
    exec(
        root,
        "DROP TRIGGER remember_deleted_session; DROP TABLE session_compatibility;
               DROP TABLE deleted_sessions;
               DELETE FROM sessions WHERE id='gone';
               INSERT INTO pending_removals VALUES('gone','all');
               UPDATE catalog SET seq=seq+1,last_delete=seq+1;",
    );
    fs::remove_file(root.join(LEGACY)).unwrap();
    start(root);
    assert_eq!(ids(root), ["live"]);
    exec(root, "DELETE FROM pending_removals");
    body(root, "GONE");
    body(root, "new");
    replace(root, json!([legacy_row("GONE"), legacy_row("new")]));
    start(root);
    assert!(one(root, "GONE").unwrap().is_none());
    assert!(one(root, "new").unwrap().is_some());
    publish(root).unwrap();
    assert_eq!(ids(root), ["live", "new"]);
}

#[test]
fn removed_ids_stay_removed_even_if_valid_transcripts_reappear() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    replace(root, json!([legacy_row("A"), legacy_row("B")]));
    start(root);
    exec(
        root,
        "DELETE FROM sessions; UPDATE catalog SET seq=seq+1,last_delete=seq+1;",
    );
    for id in ["a", "B", "C"] {
        body(root, id);
    }
    replace(
        root,
        json!([legacy_row("a"), legacy_row("B"), legacy_row("C")]),
    );
    start(root);
    assert_eq!(list(root, None, None).unwrap(), [legacy_row("C")]);
    exec(
        root,
        "DELETE FROM sessions; UPDATE catalog SET seq=seq+1,last_delete=seq+1;",
    );
    body(root, "D");
    replace(root, json!([legacy_row("C"), legacy_row("D")]));
    start(root);
    assert_eq!(list(root, None, None).unwrap(), [legacy_row("D")]);
    publish(root).unwrap();
    assert_eq!(ids(root), ["D"]);
}

#[test]
fn only_unambiguous_transcripts_import_and_unresolved_input_survives() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    start(root);
    for id in ["dup", "valid", "waiting", "pending", "bad-number"] {
        body(root, id);
    }
    fs::write(
        root.join("sessions/old.json"),
        r#"{"messages":[{"role":"user"}]}"#,
    )
    .unwrap();
    fs::create_dir(root.join("sessions-v2")).unwrap();
    let header = json!({"kind":"session-transcript","version":2,"sessionId":"good","generation":"abc","baseRevision":0,"baseline":false});
    for id in ["wrong", "good"] {
        // A V1 copy must neither block a valid V2 import nor rescue a wrong V2 ID.
        body(root, id);
        fs::write(
            root.join(format!("sessions-v2/{id}.jsonl")),
            format!("{header}\n"),
        )
        .unwrap();
    }
    exec(root, "INSERT INTO pending_removals VALUES('waiting','all')");
    replace(
        root,
        json!([legacy_row("dup"),legacy_row("DUP"),legacy_row("valid"),legacy_row("old"),
            legacy_row("missing"),legacy_row("waiting"),
            {"id":"pending","agentDir":"/w","pendingDshMutation":{"kind":"dsh-delete"}},
            {"id":"bad-number","agentDir":"/w","n":9007199254740993_u64},
            {"id":"wrong","agentDir":"/w","transcriptFormat":2},
            {"id":"good","agentDir":"/w","transcriptFormat":2}]),
    );
    let input = fs::read(root.join(LEGACY)).unwrap();
    start(root);
    assert_eq!(list(root, None, None).unwrap().len(), 3);
    for id in ["valid", "old", "good"] {
        assert!(one(root, id).unwrap().is_some());
    }
    assert_eq!(rev(root), 1);
    start(root);
    assert_eq!(rev(root), 1);
    assert!(publish(root).is_err());
    assert_eq!(fs::read(root.join(LEGACY)).unwrap(), input);
    body(root, "missing");
    start(root);
    assert_eq!(rev(root), 2);
    assert!(one(root, "missing").unwrap().is_some());
}

#[test]
fn interruption_rolls_back_rows_and_checkpoint_together_then_retries_once() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    start(root);
    for id in ["A", "B"] {
        body(root, id);
    }
    replace(root, json!([legacy_row("A"), legacy_row("B")]));
    let file = fs::read(root.join(LEGACY)).unwrap();
    exec(
        root,
        "CREATE TRIGGER interrupt BEFORE INSERT ON session_compatibility
        BEGIN SELECT RAISE(ABORT,'interrupted'); END;",
    );
    assert!(initialize(root, || Ok(true)).is_err());
    assert_eq!(rev(root), 0);
    assert!(list(root, None, None).unwrap().is_empty());
    assert_eq!(fs::read(root.join(LEGACY)).unwrap(), file);
    exec(root, "DROP TRIGGER interrupt;");
    start(root);
    start(root);
    assert_eq!(rev(root), 1);
    assert_eq!(list(root, None, None).unwrap().len(), 2);
    // Crash after the file is published, before recording the new stamp.
    add(root, "C");
    exec(
        root,
        "CREATE TRIGGER interrupt BEFORE INSERT ON session_compatibility
        BEGIN SELECT RAISE(ABORT,'interrupted'); END;",
    );
    assert!(publish(root).is_err());
    assert_eq!(ids(root), ["A", "B", "C"]);
    exec(root, "DROP TRIGGER interrupt;");
    start(root);
    assert_eq!(rev(root), 2);
    publish(root).unwrap();
    initialize(root, || panic!("recovered state should be current")).unwrap();
}

#[test]
fn changed_source_and_live_writer_cannot_be_overwritten_or_acknowledged() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    start(root);
    add(root, "local");
    let lock = root.join("sessions.lock");
    fs::create_dir(&lock).unwrap();
    fs::write(lock.join("owner"), format!("node:{}:1", std::process::id())).unwrap();
    assert!(publish(root).is_err());
    assert_eq!(ids(root), Vec::<String>::new());
    fs::remove_dir_all(lock).unwrap();
    body(root, "A");
    body(root, "B");
    replace(root, json!([legacy_row("A")]));
    assert!(publish(root).is_err());
    // Replace a same-size array during the final process check.
    let result = activate(root, |_| Ok(true), &mut |p| {
        if p == 95 {
            replace(root, json!([legacy_row("B")]));
        }
    });
    assert!(result.is_err());
    assert_eq!(rev(root), 1);
    assert!(one(root, "A").unwrap().is_none());
    assert!(publish(root).is_err());
    start(root);
    assert_eq!(rev(root), 2);
    publish(root).unwrap();
    assert_eq!(ids(root), ["local", "B"]);
}

#[test]
fn unusable_secondary_index_is_never_replaced_or_used_to_clear_sqlite() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    start(root);
    add(root, "live");
    let file = root.join(LEGACY);
    for bytes in ["[", "[null]", r#"[{"id":"B","id":"live","agentDir":"/w"}]"#] {
        fs::write(&file, bytes).unwrap();
        start(root);
        assert!(publish(root).is_err());
        assert_eq!(fs::read(&file).unwrap(), bytes.as_bytes());
        assert_eq!(rev(root), 1);
    }
    fs::remove_file(&file).unwrap();
    fs::create_dir(&file).unwrap();
    start(root);
    assert!(publish(root).is_err());
    assert!(file.is_dir());
    assert!(one(root, "live").unwrap().is_some());
}

#[test]
fn unknown_differences_from_a_store_without_deletion_history_are_preserved() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    start(root);
    add(root, "A");
    exec(
        root,
        "DROP TRIGGER remember_deleted_session; DROP TABLE session_compatibility;
               DROP TABLE deleted_sessions; DELETE FROM sessions;
               UPDATE catalog SET seq=seq+1,last_delete=seq+1;",
    );
    body(root, "A");
    replace(root, json!([legacy_row("A")]));
    start(root);
    assert!(one(root, "A").unwrap().is_none());
    assert!(publish(root).is_err());
    assert_eq!(ids(root), ["A"]);
}

#[test]
fn a_missing_marker_does_not_acknowledge_a_stale_index() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    start(root);
    add(root, "A");
    fs::remove_file(root.join(ARCHIVE)).unwrap();
    start(root);
    publish(root).unwrap();
    assert_eq!(ids(root), ["A"]);
}

#[test]
fn conflicting_workspace_identity_preserves_input_without_blocking_other_new_ids() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    replace(
        root,
        json!([{"id":"A","agentDir":"/w","projectId":"first"}]),
    );
    start(root);
    for id in ["C", "invalid"] {
        body(root, id);
    }
    replace(
        root,
        json!([{"id":"A","agentDir":"/w","projectId":"second"},
        {"id":"invalid","agentDir":"/w","projectId":{}},legacy_row("C")]),
    );
    let original = fs::read(root.join(LEGACY)).unwrap();
    start(root);
    assert_eq!(one(root, "A").unwrap().unwrap()["projectId"], "first");
    assert!(one(root, "C").unwrap().is_some());
    assert!(one(root, "invalid").unwrap().is_none());
    assert!(publish(root).is_err());
    assert_eq!(fs::read(root.join(LEGACY)).unwrap(), original);
}

#[test]
fn first_import_salvages_verified_rows_and_reserves_ambiguous_ids() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let input = r#"[{"id":"ok","agentDir":"/w"},null,{"id":"bad"},{"id":"future","agentDir":"/w","transcriptFormat":3},{"id":"dup","agentDir":"/w"},{"id":"DUP","agentDir":"/other"},{"id":"precision","agentDir":"/w","n":9007199254740993}]"#;
    fs::write(root.join(LEGACY), input).unwrap();
    start(root);
    start(root);
    assert_eq!(list(root, None, None).unwrap().len(), 1);
    let db = open(root).unwrap();
    for id in ["bad", "future", "Dup", "precision"] {
        assert!(indexed(&db, id).is_err());
        assert!(db
            .execute(
                "INSERT INTO sessions VALUES(?1,?2,1)",
                params![id, legacy_row(id).to_string()]
            )
            .is_err());
    }
    assert_eq!(fs::read(root.join(ARCHIVE)).unwrap(), input.as_bytes());
    assert_eq!(
        fs::read(root.join(DIRECTORY).join("original.json")).unwrap(),
        input.as_bytes()
    );
}

#[test]
fn truncated_index_recovers_complete_records_and_only_a_verified_temp() {
    for mode in ["none", "valid", "stale", "unrelated"] {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let input = br#"[{"id":"a","agentDir":"/w","data":{"id":"nested","agentDir":"/x"}},{"id":"b","name":"#;
        fs::write(root.join(LEGACY), input).unwrap();
        let tmp = root.join("sessions.json.tmp");
        if mode != "none" {
            let contents = if mode == "unrelated" {
                r#"[{"id":"a","agentDir":"/other"},{"id":"c","agentDir":"/w"}]"#
            } else {
                r#"[{"id":"a","agentDir":"/w","data":{"id":"nested","agentDir":"/x"}},{"id":"b","agentDir":"/w"}]"#
            };
            fs::write(&tmp, contents).unwrap();
            if mode == "stale" {
                fs::File::options()
                    .write(true)
                    .open(&tmp)
                    .unwrap()
                    .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(1_000_000_000))
                    .unwrap();
            }
        }
        body(root, "b");
        start(root);
        assert!(one(root, "a").unwrap().is_some());
        assert_eq!(one(root, "b").unwrap().is_some(), mode == "valid");
        assert!(one(root, "nested").unwrap().is_none());
        assert!(one(root, "c").unwrap().is_none());
        assert_eq!(fs::read(root.join(ARCHIVE)).unwrap(), input);
    }
}

#[test]
fn recover_interrupted_legacy_append_and_expired_ownerless_lock() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    start(root);
    let lock = root.join("session-locks/fixture-session.jsonl.lock");
    fs::create_dir_all(&lock).unwrap();
    let fixtures: Value = serde_json::from_str(include_str!(
        "../../../src/shared/fixtures/session-transcript-v2.json"
    ))
    .unwrap();
    let wire = fixtures["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "torn-tail")
        .unwrap()["wire"]
        .as_str()
        .unwrap();
    fs::create_dir_all(root.join("sessions-v2")).unwrap();
    let path = root.join("sessions-v2/fixture-session.jsonl");
    fs::write(&path, wire).unwrap();
    replace(
        root,
        json!([{"id":"fixture-session","agentDir":"/w","transcriptFormat":2}]),
    );
    start(root);
    assert!(one(root, "fixture-session").unwrap().is_none());
    assert!(indexed(&open(root).unwrap(), "fixture-session").is_err());
    #[cfg(unix)]
    fs::File::open(&lock)
        .unwrap()
        .set_modified(std::time::SystemTime::now() - Duration::from_secs(120))
        .unwrap();
    #[cfg(not(unix))]
    fs::remove_dir(&lock).unwrap();
    start(root);
    assert!(one(root, "fixture-session").unwrap().is_some());
    assert_eq!(fs::read(&path).unwrap(), wire.as_bytes());
    publish(root).unwrap();
}

#[test]
fn verified_unchanged_store_is_not_blocked_by_a_leftover_compatibility_lock() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    start(root);
    add(root, "healthy");
    let lock = root.join("sessions.lock");
    fs::create_dir(&lock).unwrap();
    fs::write(lock.join("owner"), format!("rust:{}", std::process::id())).unwrap();
    start(root);
    assert!(one(root, "healthy").unwrap().is_some());
    assert!(lock.exists());
    assert!(publish(root).is_err());
}

#[test]
fn isolates_balanced_malformed_rows_without_extracting_nested_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let input = br#"[{"id":"a","agentDir":"/w","title":"\",]"}, {"bad":[,{"id":"nested","agentDir":"/w"}]}, {"id":"x","id":"y","agentDir":"/w"}, {"id":"b","agentDir":"/w"}]"#;
    fs::write(root.join(LEGACY), input).unwrap();
    start(root);
    let db = open(root).unwrap();
    assert!(indexed(&db, "a").unwrap());
    assert!(indexed(&db, "b").unwrap());
    assert!(indexed(&db, "x").is_err());
    assert!(indexed(&db, "y").is_err());
    assert!(!indexed(&db, "nested").unwrap());
    assert_eq!(fs::read(root.join(ARCHIVE)).unwrap(), input);
}

#[test]
fn previous_store_gets_recovery_schema_without_replaying_initial_import() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    start(root);
    add(root, "live");
    exec(
        root,
        "DROP TRIGGER reserve_unresolved_session; DROP TRIGGER forget_removal_evidence;
        DROP TABLE unresolved_sessions; DROP TABLE removal_evidence;
        INSERT INTO pending_removals VALUES('old','v2');",
    );
    start(root);
    let db = open(root).unwrap();
    assert!(db.table_exists(None, "removal_evidence").unwrap());
    assert!(indexed(&db, "live").unwrap());
    publish(root).unwrap();
    assert_eq!(ids(root), ["live"]);
}

#[test]
fn invalid_id_encoding_is_local_and_torn_secondary_keeps_bindings() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let initial = br#"[{"id":"ok","agentDir":"/w"},{"id":"bad\ud800","agentDir":"/w"}]"#;
    fs::write(root.join(LEGACY), initial).unwrap();
    start(root);
    assert!(indexed(&open(root).unwrap(), "ok").unwrap());
    for id in ["ready", "torn"] {
        body(root, id);
    }
    let partial =
        br#"[{"id":"bad\ud800","agentDir":"/w"},{"id":"ready","agentDir":"/w"},{"id":"torn"#;
    fs::write(root.join(LEGACY), partial).unwrap();
    start(root);
    let db = open(root).unwrap();
    assert!(indexed(&db, "ready").unwrap());
    assert!(indexed(&db, "torn").is_err());
    let rows = restore_paths(
        root,
        &BTreeSet::from(["ready".into(), "TORN".into(), "gone".into()]),
    )
    .unwrap();
    assert_eq!(rows.len(), 2);
    assert!(rows.contains(&json!({"id":"TORN","unresolved":1})));
    assert_eq!(fs::read(root.join(LEGACY)).unwrap(), partial);
    replace(root, json!([legacy_row("ready"), legacy_row("torn")]));
    start(root);
    assert!(indexed(&db, "torn").unwrap());
    assert_eq!(fs::read(root.join(ARCHIVE)).unwrap(), initial);
}

#[test]
fn malformed_workspace_does_not_break_neighboring_im_or_tab_restore() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let input = r#"[{"id":"ok","agentDir":"/w","title":"\ud800"},{"id":"bad","agentDir":"/bad\ud800"},{"id":"project","agentDir":"/w","projectId":"p\ud800"}]"#;
    fs::write(root.join(LEGACY), input).unwrap();
    start(root);
    let db = open(root).unwrap();
    assert_eq!(list(root, None, None).unwrap().len(), 1);
    // A previous build could already have accepted this directory.
    db.execute(
        "INSERT INTO sessions VALUES('prior',?1,1)",
        [r#"{"id":"prior","agentDir":"/prior\ud800"}"#],
    )
    .unwrap();
    let ids = ["ok", "bad", "project", "prior"].map(str::to_owned);
    let rows = restore_paths(root, &BTreeSet::from(ids)).unwrap();
    assert!(indexed(&db, "ok").unwrap());
    assert!(rows.contains(&json!({"id":"ok","agentDir":"/w"})));
    for id in ["bad", "project", "prior"] {
        assert!(indexed(&db, id).is_err());
        assert!(rows.contains(&json!({"id":id,"unresolved":1})));
    }
    assert_eq!(fs::read(root.join(ARCHIVE)).unwrap(), input.as_bytes());
}

#[test]
fn first_and_supplemental_import_prefer_verified_v2_even_when_the_old_list_lacks_a_format() {
    for first in [true, false] {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        if !first {
            start(root);
        }
        body(root, "old");
        body(root, "both");
        let v1 = root.join("sessions/both.jsonl");
        let v2 = root.join("sessions-v2/both.jsonl");
        fs::create_dir_all(v2.parent().unwrap()).unwrap();
        crate::session_transcript::v2_fixture::write(
            &v2,
            r#"{"id":"u","role":"user","content":"new"}"#,
        )
        .unwrap();
        let original = (fs::read(&v1).unwrap(), fs::read(&v2).unwrap());
        let rows = json!([legacy_row("old"), legacy_row("both")]);
        replace(root, rows.clone());
        start(root);
        assert_eq!(one(root, "both").unwrap().unwrap()["transcriptFormat"], 2);
        assert!(one(root, "old")
            .unwrap()
            .unwrap()
            .get("transcriptFormat")
            .is_none());
        assert!(!root.join("sessions-v2/old.jsonl").exists());
        replace(root, json!([legacy_row("both"), legacy_row("old")]));
        start(root);
        publish(root).unwrap();
        assert_eq!(one(root, "both").unwrap().unwrap()["transcriptFormat"], 2);
        assert_eq!((fs::read(v1).unwrap(), fs::read(v2).unwrap()), original);
    }
}

#[test]
fn supplemental_json_checks_the_same_ownership_as_activation() {
    let fixtures: Value = serde_json::from_str(include_str!(
        "../../../src/shared/fixtures/session-transcript-v2.json"
    ))
    .unwrap();
    for case in fixtures["legacySnapshots"].as_array().unwrap() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        start(root);
        let mut snapshot = case["snapshot"].clone();
        snapshot["messages"] = json!([{"role":"user","content":"hello"}]);
        fs::create_dir_all(root.join("sessions")).unwrap();
        fs::write(root.join("sessions/demo.json"), snapshot.to_string()).unwrap();
        replace(
            root,
            json!([{"id":"demo","agentDir":"/workspace","projectId":"project"}]),
        );
        start(root);
        assert_eq!(
            !list(root, None, None).unwrap().is_empty(),
            case["accepted"],
            "{case}"
        );
    }
}
