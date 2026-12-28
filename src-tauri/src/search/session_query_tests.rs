use super::*;
use crate::session_transcript::v2_fixture;
use serde_json::json;

fn fixture(bodies: &[&str]) -> (tempfile::TempDir, Arc<SessionIndex>, Vec<Value>) {
    let temp = tempfile::tempdir().unwrap();
    fs::create_dir_all(temp.path().join("sessions-v2")).unwrap();
    let base = chrono::DateTime::parse_from_rfc3339("2026-09-01T00:00:00Z").unwrap();
    let metadata: Vec<_> = bodies
        .iter()
        .enumerate()
        .map(|(i, body)| {
            let id = format!("session-{i:04}");
            v2_fixture::write(
                temp.path().join("sessions-v2").join(format!("{id}.jsonl")),
                format!(
                    "{}\n",
                    json!({"id": format!("m-{i}"), "role": "user", "content": body})
                ),
            )
            .unwrap();
            json!({"id": id, "transcriptFormat":2, "title": "Conversation", "agentDir": "/workspace",
            "createdAt": base.to_rfc3339(),
            "lastActiveAt": (base + chrono::Duration::minutes(i as i64)).to_rfc3339(),
            "userTags": ["Alpha"], "providerEnvJson": "must-be-redacted"})
        })
        .collect();
    write_metadata(temp.path(), &metadata);
    let index =
        Arc::new(SessionIndex::new(temp.path().join("index"), temp.path().to_path_buf()).unwrap());
    index.reconcile(None).unwrap();
    (temp, index, metadata)
}

fn write_metadata(dir: &Path, metadata: &[Value]) {
    crate::session_index::seed(&dir, &json!(metadata));
}

fn request(query: &str, generation: u64) -> SessionSearchRequest {
    SessionSearchRequest {
        consumer_id: "overlay".into(),
        generation,
        query: query.into(),
        tag: None,
        workspaces: vec!["/workspace".into()],
        filters: Default::default(),
    }
}

fn page_request(result: &SessionSearchResult, generation: u64) -> SessionSearchPageRequest {
    SessionSearchPageRequest {
        session_id: None,
        consumer_id: "overlay".into(),
        generation,
        query_id: result.query_id.clone(),
        cursor: result.next_cursor.unwrap(),
    }
}

#[tokio::test]
async fn paginates_all_sessions_in_frozen_order_and_retries_the_same_cursor() {
    let (temp, index, mut metadata) = fixture(&vec!["needle"; 161]);
    let first = index
        .start_search("main", request("needle", 1))
        .await
        .unwrap();
    assert_eq!(first.hits.len(), 20);
    assert_eq!(first.total_count, 161);
    assert_eq!(first.hits[0].session_id, "session-0160");
    assert_eq!(first.hits[0].session["providerEnvJson"], "[redacted]");
    let next = page_request(&first, 1);
    metadata[140]["lastActiveAt"] = json!("2099-01-01T00:00:00Z");
    write_metadata(temp.path(), &metadata);
    let second = index.next_search_page("main", next.clone()).await.unwrap();
    let repeated = index.next_search_page("main", next).await.unwrap();
    assert_eq!(
        serde_json::to_value(&second.hits).unwrap(),
        serde_json::to_value(&repeated.hits).unwrap()
    );
    assert_eq!(second.hits[0].session_id, "session-0140");
    assert_eq!(second.hits[0].last_active_at, "2026-09-01T02:20:00+00:00");
    let mut ids: Vec<_> = first
        .hits
        .iter()
        .chain(&second.hits)
        .map(|h| h.session_id.clone())
        .collect();
    let mut current = second;
    while current.next_cursor.is_some() {
        current = index
            .next_search_page("main", page_request(&current, 1))
            .await
            .unwrap();
        assert!(current.hits.len() <= PAGE_SIZE);
        ids.extend(current.hits.iter().map(|h| h.session_id.clone()));
    }
    assert_eq!(
        ids,
        (0..161)
            .rev()
            .map(|i| format!("session-{i:04}"))
            .collect::<Vec<_>>()
    );
}

#[tokio::test]
async fn applies_current_visibility_before_page_budget_and_drops_removed_sessions() {
    let (temp, index, mut metadata) = fixture(&vec!["needle"; 50]);
    metadata[49]["agentDir"] = json!("/removed");
    metadata[48]["userTags"] = json!(["Beta"]);
    metadata[47]["materializationState"] = json!("prepared");
    write_metadata(temp.path(), &metadata);
    let mut input = request("needle", 1);
    input.tag = Some("Alpha".into());
    let first = index.start_search("main", input).await.unwrap();
    assert_eq!(first.total_count, 47);
    assert_eq!(first.hits[0].session_id, "session-0046");
    metadata.retain(|m| m["id"] != "session-0026");
    write_metadata(temp.path(), &metadata);
    let second = index
        .next_search_page("main", page_request(&first, 1))
        .await
        .unwrap();
    assert_eq!(second.hits.len(), 20);
    assert_eq!(second.hits[0].session_id, "session-0025");
    assert_eq!(second.hits.last().unwrap().session_id, "session-0006");
    fs::write(temp.path().join("sessions.sqlite/identity"), "invalid").unwrap();
    assert!(index
        .next_search_page("main", page_request(&second, 1))
        .await
        .unwrap_err()
        .contains("Session metadata unavailable"));
}

#[tokio::test]
async fn excluded_sessions_only_reenter_on_a_fresh_query() {
    let (temp, index, mut metadata) = fixture(&vec!["needle"; 50]);
    let mut input = request("needle", 1);
    input.tag = Some("Alpha".into());
    let first = index.start_search("main", input.clone()).await.unwrap();
    // One previously loaded row and one upcoming row lose eligibility.
    metadata[49]["userTags"] = json!([]);
    metadata[29]["userTags"] = json!([]);
    write_metadata(temp.path(), &metadata);
    let second = index
        .next_search_page("main", page_request(&first, 1))
        .await
        .unwrap();
    assert_eq!(second.total_count, 48);
    assert_eq!(second.removed_session_ids.len(), 2);
    metadata[49]["userTags"] = json!(["Alpha"]);
    metadata[29]["userTags"] = json!(["Alpha"]);
    write_metadata(temp.path(), &metadata);
    let last = index
        .next_search_page("main", page_request(&second, 1))
        .await
        .unwrap();
    assert_eq!(last.total_count, 48);
    assert_eq!(last.removed_session_ids.len(), 2);
    assert!(last.next_cursor.is_none());
    assert_eq!(
        first.hits.len() - 1 + second.hits.len() + last.hits.len(),
        48
    );
    input.generation = 2;
    assert_eq!(
        index.start_search("main", input).await.unwrap().total_count,
        50
    );
}

#[tokio::test]
async fn uses_current_metadata_dates_with_offsets_unknowns_and_stable_ties() {
    let (temp, index, mut metadata) = fixture(&vec!["needle"; 5]);
    metadata[0]["lastActiveAt"] = json!("2026-09-01T01:00:00+08:00");
    metadata[1]["lastActiveAt"] = json!("2026-08-31T18:00:00Z");
    metadata[2]["lastActiveAt"] = json!("2026-08-31T18:00:00Z");
    metadata[3].as_object_mut().unwrap().remove("lastActiveAt");
    metadata[4]["lastActiveAt"] = json!("broken");
    write_metadata(temp.path(), &metadata);
    let result = index
        .start_search("main", request("needle", 1))
        .await
        .unwrap();
    assert_eq!(
        result
            .hits
            .iter()
            .map(|h| h.session_id.as_str())
            .collect::<Vec<_>>(),
        vec![
            "session-0001",
            "session-0002",
            "session-0000",
            "session-0003",
            "session-0004"
        ]
    );
    assert_eq!(result.hits[0].last_active_at, "2026-08-31T18:00:00Z");
}

#[tokio::test]
async fn requires_combined_terms_and_preserves_explicit_or_chinese_and_phrases() {
    let (_temp, index, _) = fixture(&[
        "alpha beta",
        "alpha",
        "beta",
        "微信连接失败",
        "微信消息正常",
        "连接失败",
    ]);
    for (generation, query, expected) in [
        (1, "alpha beta", 1),
        (2, "alpha OR beta", 3),
        (3, "\"alpha beta\"", 1),
        (4, "微信 连接失败", 1),
        (5, "微信 OR 连接失败", 3),
    ] {
        let result = index
            .start_search("main", request(query, generation))
            .await
            .unwrap();
        assert_eq!(result.total_count, expected, "{query}");
        assert!(
            result.hits.iter().any(|h| !h.snippet_highlights.is_empty()),
            "{query}"
        );
    }
}

#[tokio::test]
async fn late_close_cannot_cancel_new_search_and_close_before_start_cannot_resurrect() {
    let (_temp, index, _) = fixture(&["needle"]);
    index.close_search("main", "overlay", 1);
    assert!(index
        .start_search("main", request("needle", 1))
        .await
        .unwrap_err()
        .contains(CANCELLED));
    let result = index
        .start_search("main", request("needle", 2))
        .await
        .unwrap();
    index.close_search("main", "overlay", 1);
    let page = SessionSearchPageRequest {
        session_id: None,
        consumer_id: "overlay".into(),
        generation: 2,
        query_id: result.query_id,
        cursor: 0,
    };
    assert_eq!(
        index
            .next_search_page("main", page.clone())
            .await
            .unwrap()
            .hits
            .len(),
        1
    );
    index.close_search("main", "overlay", 2);
    assert!(index.next_search_page("main", page).await.is_err());
    let state = index.state.read().unwrap();
    assert!(state.as_ref().unwrap().searches.lock().unwrap().is_empty());
}

#[tokio::test]
async fn cancelled_queued_query_leaves_without_waiting_for_the_running_job() {
    let (_temp, index, _) = fixture(&["needle"]);
    let permit = index.queries.gate.clone().acquire_owned().await.unwrap();
    let worker_index = index.clone();
    let queued = tauri::async_runtime::spawn(async move {
        worker_index
            .start_search("main", request("needle", 1))
            .await
    });
    tokio::time::timeout(Duration::from_secs(2), async {
        while !index
            .queries
            .intents
            .lock()
            .unwrap()
            .contains_key("main\0overlay")
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    index.close_search("main", "overlay", 1);
    assert!(tokio::time::timeout(Duration::from_secs(2), queued)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err()
        .contains(CANCELLED));
    drop(permit);
}

#[tokio::test]
async fn expiry_and_index_recovery_release_snapshot_readers() {
    let (_temp, index, _) = fixture(&["needle"]);
    let first = index
        .start_search("main", request("needle", 1))
        .await
        .unwrap();
    let weak = {
        let state = index.state.read().unwrap();
        let snapshots = state.as_ref().unwrap().searches.lock().unwrap();
        let snapshot = snapshots.get("main\0overlay").unwrap();
        let weak = Arc::downgrade(snapshot);
        *snapshot.touched.lock().unwrap() = Instant::now() - IDLE_TTL;
        weak
    };
    index.prune_searches();
    assert!(weak.upgrade().is_none());
    let second = index
        .start_search("main", request("needle", 2))
        .await
        .unwrap();
    let weak = {
        let state = index.state.read().unwrap();
        let snapshots = state.as_ref().unwrap().searches.lock().unwrap();
        Arc::downgrade(snapshots.get("main\0overlay").unwrap())
    };
    let attempts = std::sync::atomic::AtomicUsize::new(0);
    index
        .with_recovery("test recovery", |_| {
            if attempts.fetch_add(1, Ordering::Relaxed) < 2 {
                Err(INDEX_RECOVERY_REQUIRED.to_string())
            } else {
                Ok(())
            }
        })
        .unwrap();
    assert!(weak.upgrade().is_none());
    let page = SessionSearchPageRequest {
        session_id: None,
        consumer_id: "overlay".into(),
        generation: 2,
        query_id: second.query_id,
        cursor: 0,
    };
    assert!(index
        .next_search_page("main", page)
        .await
        .unwrap_err()
        .contains(EXPIRED));
    assert_ne!(
        first.query_id,
        index
            .start_search("main", request("needle", 3))
            .await
            .unwrap()
            .query_id
    );
}

#[test]
fn session_schema_upgrade_preserves_file_schema_version() {
    assert_eq!(super::super::super::schema::SCHEMA_VERSION, 3);
    let (temp, index, _) = fixture(&["needle"]);
    drop(index);
    fs::write(temp.path().join("index/.schema_version"), "6").unwrap();
    let reopened = SessionIndex::new(temp.path().join("index"), temp.path().to_path_buf()).unwrap();
    // The transcript and metadata are unchanged. The old turn keys still need rebuilding.
    assert_eq!(reopened.reconcile(None).unwrap().rebuilt, 1);
    assert_eq!(reopened.search("needle", 20).unwrap().total_count, 1);
    assert_eq!(
        fs::read_to_string(temp.path().join("index/.schema_version")).unwrap(),
        "7"
    );
}

/// Explicit, local-only benchmark of the production collector, metadata IO,
/// snapshot and page path. Run with --ignored --nocapture in a release build.
#[tokio::test]
#[ignore = "synthetic performance fixture; run explicitly"]
async fn benchmark_production_session_paging() {
    for count in [1_000, 10_000] {
        let (temp, index, metadata) = fixture(&vec!["common 微信连接失败"; count]);
        index
            .with_recovery("benchmark fixture", |state| {
                let mut writer = state.writer.lock().unwrap();
                for (i, session) in metadata.iter().enumerate() {
                    // The newest page includes a long conversation; every 250th
                    // Session also matches a sparse query.
                    for message in 0..if i + 1 == count { 20_000 } else { 100 } {
                        let content = format!(
                            "common 微信连接失败 conversation {i} message {message} {} {}",
                            if i % 250 == 0 { "sparse" } else if message==0 {"firstpart"}else if message==1{"secondpart"}else { "ordinary" },
                            "Review the implementation and explain the current state. ".repeat(6)
                        );
                        writer
                            .add_document(
                                doc!(state.fields.session_id => session["id"].as_str().unwrap(),
                        state.fields.message_id => format!("m-{i}-{message}"),
                        state.fields.turn_key=>format!("t:{}",message/2),state.fields.position=>message as u64+1,
                        state.fields.role => "user", state.fields.content => content),
                            )
                            .unwrap();
                    }
                }
                writer.commit().unwrap();
                state.reader.reload().unwrap();
                eprintln!(
                    "benchmark sessions={count} documents={} segments={}",
                    state.reader.searcher().num_docs(),
                    state.reader.searcher().segment_readers().len()
                );
                Ok(())
            })
            .unwrap();
        let mut generation = 0;
        for (query, relevant) in [
            ("common", false),
            ("sparse", false),
            ("微信 连接失败", false),
            ("firstpart secondpart", false),
            ("common", true),
        ] {
            let mut first_times = Vec::new();
            let mut page_times = Vec::new();
            for run in 0..33 {
                generation += 1;
                let mut search = request(query, generation);
                search.filters.relevant = relevant;
                let start = Instant::now();
                let first = index.start_search("bench", search).await.unwrap();
                if run >= 3 {
                    first_times.push(start.elapsed().as_secs_f64() * 1000.0);
                }
                assert_eq!(
                    first.total_count,
                    if query == "firstpart secondpart" {
                        count - count / 250
                    } else if query == "sparse" {
                        count / 250
                    } else {
                        count
                    }
                );
                assert_eq!(first.hits.len(), first.total_count.min(20));
                if first.next_cursor.is_some() {
                    let start = Instant::now();
                    let next = index
                        .next_search_page("bench", page_request(&first, generation))
                        .await
                        .unwrap();
                    if run >= 3 {
                        page_times.push(start.elapsed().as_secs_f64() * 1000.0);
                    }
                    assert_eq!(next.hits.len(), 20);
                }
                index.close_search("bench", "overlay", generation);
            }
            first_times.sort_by(f64::total_cmp);
            page_times.sort_by(f64::total_cmp);
            eprintln!("benchmark sessions={count} query={query:?} relevant={relevant} first_ms_median={:.2} first_ms_p95={:.2} page_ms_median={:?} page_ms_p95={:?}",
                first_times[15], first_times[28], page_times.get(15), page_times.get(28));
        }
        drop(index);
        drop(temp);
    }
}

#[tokio::test]
async fn cli_scopes_groups_and_pages_evidence() {
    let (temp, index, meta) =
        fixture(&["ignored", "rollback upgrade", "ignored", "rollback upgrade"]);
    let write = |n, lines: Vec<Value>| {
        v2_fixture::write(
            temp.path()
                .join(format!("sessions-v2/session-{n:04}.jsonl")),
            lines
                .iter()
                .map(Value::to_string)
                .collect::<Vec<_>>()
                .join("\n")
                + "\n",
        )
        .unwrap();
    };
    write(
        0,
        vec![
            json!({"id":"u","role":"user","turnId":"a","content":"upgrade","timestamp":"2026-12-01T00:00:00Z"}),
            json!({"id":"a","role":"assistant","turnId":"a","content":[{"id":"block1","type":"text","text":"rollback"},{"id":"block2","type":"thinking","thinking":"secret"}],"timestamp":"2026-12-02T00:00:00Z"}),
            json!({"id":"b","role":"user","turnId":"b","content":"secret"}),
        ],
    );
    write(
        2,
        vec![
            json!({"id":"u","role":"user","turnId":"a","content":"upgrade"}),
            json!({"id":"a","role":"assistant","turnId":"b","content":"rollback"}),
        ],
    );
    index.reconcile(None).unwrap();
    let allowed: Vec<_> = meta.iter().take(3).map(|m| &m["id"]).collect();
    let base = json!({"scope":{"agentId":"agent","workspaceId":"p"},"owner":"owner",
        "allowed":allowed,"current":"session-0000","prior":["u","a"],"query":"upgrade rollback","limit":1});
    let search = |v: Value| index.history(serde_json::from_value(v).unwrap());
    let first = search(base.clone()).await.unwrap();
    assert_eq!(first["hits"][0]["sessionId"], "session-0001");
    assert!(first["nextCursor"].is_string());
    let mut continuation = base.clone();
    continuation["cursor"] = first["nextCursor"].clone();
    continuation["query"] = Value::Null;
    let next = search(continuation.clone()).await.unwrap();
    assert_eq!(next["hits"][0]["sessionId"], "session-0000");
    assert_eq!(next["hits"][0]["chunks"][1]["messageId"], "a");
    assert_eq!(next["hits"][0]["chunks"][0]["matchId"], "u");
    assert!(next["nextCursor"].is_null());
    assert_eq!(search(continuation.clone()).await.unwrap(), next);
    let mut recent = base.clone();
    recent["sort"] = json!("recent");
    assert_eq!(
        search(recent).await.unwrap()["hits"][0]["sessionId"],
        "session-0000"
    );
    let mut hidden = base.clone();
    hidden["query"] = json!("secret");
    assert_eq!(search(hidden).await.unwrap()["hits"], json!([]));
    let mut wrong = continuation.clone();
    wrong["owner"] = json!("another");
    assert!(search(wrong).await.is_err());
    write(0, vec![json!({"id":"a","role":"user","content":"deleted"})]);
    assert!(search(continuation).await.is_err());
}

#[tokio::test]
#[ignore = "Synthetic 100k-message history benchmark, run explicitly with --ignored --nocapture"]
async fn cli_history_benchmark() {
    let (temp, index, meta) = fixture(&vec!["seed"; 1000]);
    for i in 0..1000 {
        let mut body = String::new();
        for j in 0..100 {
            let term = if j % 2 == 0 { "upgrade" } else { "rollback" };
            let extra = if i == 7 && j == 0 { " zirconium" } else { "" };
            body.push_str(
                &json!({"id":format!("m{j}"),"role":if j%2==0 {"user"}else{"assistant"},
                "turnId":format!("t{}",j/2),"content":format!("deployment {term} batch {i}{extra}"),
                "timestamp":format!("2026-10-01T01:{:02}:00Z",j/2)})
                .to_string(),
            );
            body.push('\n');
        }
        v2_fixture::write(
            temp.path()
                .join(format!("sessions-v2/session-{i:04}.jsonl")),
            body,
        )
        .unwrap();
    }
    let start = std::time::Instant::now();
    index.reconcile(None).unwrap();
    eprintln!("index cold {:?}", start.elapsed());
    let ids = meta.iter().map(|m| &m["id"]).collect::<Vec<_>>();
    let base = json!({"allowed":ids,"owner":"bench","scope":{"agentId":"agent","workspaceId":"p"},"limit":5});
    let count = std::env::var("HISTORY_BENCH_RUNS")
        .ok()
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(50)
        .max(1);
    let mut cursor = Value::Null;
    for (q, sort) in [
        ("zirconium", "relevance"),
        ("deployment", "relevance"),
        ("upgrade rollback", "relevance"),
        ("deployment", "recent"),
        ("", "next"),
    ] {
        let mut times = Vec::new();
        for n in 0..=count {
            let mut input = base.clone();
            if sort == "next" {
                input["cursor"] = cursor.clone()
            } else {
                input["query"] = json!(q);
                input["sort"] = json!(sort);
            }
            let start = std::time::Instant::now();
            let page = index
                .history(serde_json::from_value(input).unwrap())
                .await
                .unwrap();
            assert!(!page["hits"].as_array().unwrap().is_empty());
            cursor = page["nextCursor"].clone();
            let elapsed = start.elapsed();
            if n == 0 {
                eprintln!("{q} {sort} first {elapsed:?}");
            } else {
                times.push(elapsed);
            }
        }
        times.sort();
        eprintln!(
            "{q} {sort} n={count} P95 {:?}",
            times[(count * 95).div_ceil(100) - 1]
        );
    }
}

#[tokio::test]
async fn cli_evidence_filters_phrases_partial_and_title_only() {
    let (temp, index, mut meta) = fixture(&["seed", "irrelevant"]);
    meta[1]["title"] = json!("database migration");
    write_metadata(temp.path(), &meta);
    let rows = [
        json!({"id":"1","role":"user","content":"database migration","timestamp":"2026-10-01T00:00:00Z"}),
        json!({"id":"2","role":"assistant","content":"migration database","timestamp":"2026-10-02T00:00:00Z"}),
        json!({"id":"3","role":"user","content":"<system-reminder>private</system-reminder>"}),
        json!({"id":"4","role":"assistant","content":"[{\"type\":\"thinking\",\"text\":\"private\""}),
        json!({"id":"5","role":"user","content":"<system-reminder><myagents-session-event type=\"send.request\"><payload>handoff</payload></myagents-session-event></system-reminder>"}),
    ];
    v2_fixture::write(
        temp.path().join("sessions-v2/session-0000.jsonl"),
        rows.iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n")
            + "\n",
    )
    .unwrap();
    index.reconcile(None).unwrap();
    let query = |patch: Value| {
        let mut request = json!({"scope":{"agentId":"agent","workspaceId":"p"},"owner":"owner",
            "allowed":["session-0000","session-0001"],"query":"DATABASE migration"});
        request
            .as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        index.history(serde_json::from_value(request).unwrap())
    };
    let page = query(json!({"match":"phrase"})).await.unwrap();
    assert_eq!(page["coverage"], "partial");
    assert_eq!(page["warnings"][0], "HISTORY_UNREADABLE");
    assert_eq!(page["hits"][0]["chunks"].as_array().unwrap().len(), 1);
    assert_eq!(page["hits"][1]["titleMatched"], true);
    assert_eq!(page["hits"][1]["chunks"], json!([]));
    assert_eq!(
        query(json!({"query":"private"})).await.unwrap()["hits"],
        json!([])
    );
    assert_eq!(
        query(json!({"query":"handoff"})).await.unwrap()["hits"][0]["chunks"][0]["kind"],
        "collaboration_request"
    );
    assert_eq!(
        query(json!({"role":"assistant","until":"2026-10-02T00:00:00Z"}))
            .await
            .unwrap()["hits"],
        json!([])
    );
    assert_eq!(
        query(json!({"match":"any","query":"database missing","since":"2026-10-02T00:00:00Z"}))
            .await
            .unwrap()["hits"][0]["chunks"][0]["messageId"],
        "2"
    );
}

/// Six pre-labelled groups, five questions each. The first record contains
/// the evidence, the last record is never authorized. Recent distractors make
/// truncating by activity before ranking observable.
#[tokio::test]
async fn cli_history_thirty_questions() {
    let (temp, index, mut meta) = fixture(&vec!["seed"; 8]);
    let mut files = vec![Vec::new(); 8];
    let mut labels = Vec::new();
    for (group, topic) in [
        "migration",
        "proposal",
        "timeline",
        "comparison",
        "handoff",
        "absent",
    ]
    .iter()
    .enumerate()
    {
        for i in 0..5 {
            let term = format!("{topic}{i}");
            let q = match i {
                0 => format!("方案 {term}"),
                1 => format!("{term}:E712"),
                2 => format!("{term}.ts"),
                3 => format!("ID-{term}"),
                _ => term.clone(),
            };
            let anchor = format!("answer-{term}");
            let text=match group {
                1=>format!("suggest {q}"),
                2=>format!("{} {q}","很长的历史 ".repeat(128)),
                4=>format!("<system-reminder><myagents-session-event type=\"send.request\"><payload>{q}</payload></myagents-session-event></system-reminder>"),
                _=>q.clone(),
            };
            files[0].push(
                json!({"id":anchor,"role":if group==1{"assistant"}else{"user"},"content":text}),
            );
            if group == 1 {
                files[0].push(json!({"id":format!("decision-{term}"),"role":"user","content":"Rejected. Do not proceed."}));
            }
            if group == 3 {
                for (n, rows) in files.iter_mut().enumerate().take(7).skip(1) {
                    for j in 0..n {
                        rows.push(json!({"id":format!("copy-{term}-{j}"),"role":"assistant","content":format!("unrelated verbose repeated background from a different branch {q}")}));
                    }
                }
            }
            files[7].push(json!({"id":format!("secret-{term}"),"role":"user","content":q}));
            labels.push((q, anchor, group));
        }
    }
    for (n, rows) in files.iter().enumerate() {
        v2_fixture::write(
            temp.path()
                .join(format!("sessions-v2/session-{n:04}.jsonl")),
            rows.iter()
                .map(Value::to_string)
                .collect::<Vec<_>>()
                .join("\n")
                + "\n",
        )
        .unwrap();
    }
    meta[6]["title"] = json!("migration4");
    write_metadata(temp.path(), &meta);
    index.reconcile(None).unwrap();
    let allowed = meta.iter().take(7).map(|m| &m["id"]).collect::<Vec<_>>();
    let prior = labels
        .iter()
        .filter(|(_, _, group)| *group != 5)
        .map(|(_, id, _)| id)
        .collect::<Vec<_>>();
    let mut bytes = 0;
    let mut activity = 0;
    let mut recent_list = 0;
    let mut listed: Vec<_> = meta.iter().take(7).collect();
    listed.sort_by(|a, b| b["lastActiveAt"].as_str().cmp(&a["lastActiveAt"].as_str()));
    let mut evidence = 0;
    for (q, anchor, group) in &labels {
        let input = json!({"owner":"quality","allowed":allowed,"current":"session-0000","prior":prior,
            "query":q,"scope":{"agentId":"agent","workspaceId":"p"}});
        let page = index
            .history(serde_json::from_value(input.clone()).unwrap())
            .await
            .unwrap();
        let len = serde_json::to_vec(&page).unwrap().len();
        assert!(len <= 12288);
        bytes += len;
        let hits = page["hits"].as_array().unwrap();
        assert!(hits.iter().all(|v| v["sessionId"] != "session-0007"));
        if *group == 5 {
            assert!(hits.is_empty());
            continue;
        }
        assert_eq!(hits[0]["sessionId"], "session-0000", "{q}");
        let chunk = &hits[0]["chunks"][0];
        assert_eq!(&chunk["messageId"], anchor);
        let at = files[0].iter().position(|v| v["id"] == *anchor).unwrap();
        if *group == 1 {
            assert_eq!(files[0][at + 1]["content"], "Rejected. Do not proceed.");
        }
        if *group == 2 {
            assert!(chunk["start"].as_u64().unwrap() > 0);
        }
        if *group == 4 {
            assert_eq!(chunk["kind"], "collaboration_request");
        }
        evidence += 1;
        let mut all = input;
        all["limit"] = json!(20);
        let full = index
            .history(serde_json::from_value(all).unwrap())
            .await
            .unwrap();
        let mut ordered = full["hits"].as_array().unwrap().clone();
        ordered.sort_by(|a, b| b["lastActiveAt"].as_str().cmp(&a["lastActiveAt"].as_str()));
        if ordered
            .iter()
            .take(5)
            .any(|v| v["sessionId"] == "session-0000")
        {
            activity += 1;
        }
        if listed.iter().take(5).any(|v| v["id"] == "session-0000") {
            recent_list += 1;
        }
    }
    assert_eq!(evidence, 25);
    eprintln!("synthetic R@5 {evidence}/25, activity-order {activity}/25, recent list {recent_list}/25, negative 5/5, compact search data {bytes} bytes");
}

#[tokio::test]
async fn cli_and_desktop_skip_legacy_until_the_targeted_upgrade_commits() {
    let (temp, index, mut meta) = fixture(&["olivine"]);
    let path = temp.path().join("sessions-v2/session-0000.jsonl");
    let legacy = temp.path().join("sessions/session-0000.json");
    fs::create_dir_all(legacy.parent().unwrap()).unwrap();
    let old = json!({"messages":[{"id":"old","role":"user","content":"olivine"}]}).to_string();
    fs::write(&legacy, &old).unwrap();
    meta[0].as_object_mut().unwrap().remove("transcriptFormat");
    meta[0]["title"] = json!("legacyonly");
    write_metadata(temp.path(), &meta);
    let query = || {
        index.history(serde_json::from_value(json!({"owner":"user","allowed":["session-0000"],"scope":{"agentId":"agent","workspaceId":"p"},"query":"olivine"})).unwrap())
    };
    // A stale result must already be hidden before the watcher removes it.
    assert_eq!(query().await.unwrap()["hits"], json!([]));
    assert_eq!(index.search("olivine", 10).unwrap().total_count, 0);
    fs::remove_file(&path).unwrap();
    assert_eq!(index.reconcile(None).unwrap().deleted, 1);
    assert_eq!(index.search("legacyonly", 10).unwrap().total_count, 0);
    assert!(!path.exists());
    v2_fixture::write(
        &path,
        json!({"id":"new","role":"user","content":"olivine"}).to_string(),
    )
    .unwrap();
    index.reconcile(None).unwrap();
    assert_eq!(index.search("olivine", 10).unwrap().total_count, 0);
    meta[0]["transcriptFormat"] = json!(2);
    write_metadata(temp.path(), &meta);
    index.reconcile(None).unwrap();
    assert_eq!(
        query().await.unwrap()["hits"][0]["chunks"][0]["messageId"],
        "new"
    );
    assert_eq!(fs::read_to_string(legacy).unwrap(), old);
}

#[tokio::test]
async fn cli_minimum_message_cover_and_disjoint_windows_fit_on_one_page() {
    let (temp, index, _) = fixture(&["ignored"]);
    let path = temp.path().join("sessions-v2/session-0000.jsonl");
    let write = |parts: &[&str]| {
        let lines = parts
            .iter()
            .enumerate()
            .map(|(n, part)| {
                json!({"turnId":"turn","id":format!("row{n}"),"role":"user",
                "content":part.replace(' ', &" filler ".repeat(40))})
                .to_string()
            })
            .collect::<Vec<_>>()
            .join("\n");
        v2_fixture::write(&path, lines).unwrap();
        index.reconcile(None).unwrap();
    };
    let query = |q: &str| {
        index.history(
            serde_json::from_value(json!({"owner":"user","allowed":["session-0000"],
        "scope":{"agentId":"agent","workspaceId":"p"},"query":q}))
            .unwrap(),
        )
    };
    write(&[
        "alpha bravo cider delta",
        "alpha bravo echo",
        "cider delta foxtrot",
    ]);
    let page = query("alpha bravo cider delta echo foxtrot").await.unwrap();
    assert!(page["hits"][0]["chunks"]
        .as_array()
        .unwrap()
        .iter()
        .all(|c| c["messageId"] != "row0"));
    write(&[
        "alpha bravo cider delta echo foxtrot golf",
        "alpha bravo cider delta echo foxtrot hotel",
    ]);
    let page = query("alpha bravo cider delta echo foxtrot golf hotel")
        .await
        .unwrap();
    let chunks = page["hits"][0]["chunks"].as_array().unwrap();
    assert_eq!(chunks.len(), 8);
    assert!(chunks.iter().all(|c| c.get("_anchor").is_none()));
    assert_eq!(chunks[7]["messageId"], "row1");
    assert!(page["nextCursor"].is_null());
}

#[tokio::test]
async fn cli_v2_append_across_restart_preserves_turn_and_message_order() {
    use std::io::Write;
    for explicit in [false, true] {
        let (temp, index, _) = fixture(&["first message"]);
        let file = temp.path().join("sessions-v2/session-0000.jsonl");
        let append = |id: &str, role: &str, content: &str| {
            let mut row = json!({"id":id,"role":role,"content":content});
            if explicit {
                row["turnId"] = json!("turn");
            }
            write!(
                fs::OpenOptions::new().append(true).open(&file).unwrap(),
                "{}",
                v2_fixture::delta(if role == "user" { 2 } else { 3 }, &row.to_string())
            )
            .unwrap();
        };
        append("question", "user", "upgrade");
        assert_eq!(index.reconcile(None).unwrap().updated, 1);
        drop(index);
        append("answer", "assistant", "rollback");
        let open = |name: &str| {
            Arc::new(SessionIndex::new(temp.path().join(name), temp.path().to_path_buf()).unwrap())
        };
        let resumed = open("index");
        assert_eq!(resumed.reconcile(None).unwrap().rebuilt, 1);
        let rebuilt = open("rebuilt");
        rebuilt.reconcile(None).unwrap();
        let request = || {
            serde_json::from_value(json!({"owner":"user","allowed":["session-0000"],
            "scope":{"agentId":"agent","workspaceId":"p"},"query":"upgrade rollback"}))
            .unwrap()
        };
        let page = resumed.history(request()).await.unwrap();
        assert_eq!(page, rebuilt.history(request()).await.unwrap());
        let chunks = &page["hits"][0]["chunks"];
        assert_eq!(chunks[0]["messageId"], "question");
        assert_eq!(chunks[1]["messageId"], "answer");
        assert_eq!(chunks[1]["matchId"], "question");
    }
}

#[tokio::test]
async fn cli_unindexed_title_returns_safe_partial_page_until_reconciliation() {
    let (temp, index, mut meta) = fixture(&["zirconium", "unrelated"]);
    let mut fresh = meta[1].clone();
    fresh["id"] = json!("new");
    fresh["title"] = json!("zirconium");
    v2_fixture::write(temp.path().join("sessions-v2/new.jsonl"), "").unwrap();
    meta.push(fresh);
    meta[1]["title"] = json!("zirconium");
    write_metadata(temp.path(), &meta);
    let search = |allowed: Value| {
        index.history(
            serde_json::from_value(json!({"owner":"user","allowed":allowed,
        "scope":{"agentId":"agent","workspaceId":"p"},"query":"zirconium"}))
            .unwrap(),
        )
    };
    let ids = json!(["session-0000", "session-0001", "new"]);
    let first = search(ids.clone()).await.unwrap();
    assert_eq!(first["coverage"], "partial");
    assert_eq!(first["warnings"], json!(["INDEX_INCOMPLETE"]));
    assert_eq!(first["hits"].as_array().unwrap().len(), 1);
    assert_eq!(first["hits"][0]["sessionId"], "session-0000");
    assert_eq!(
        search(json!(["new"])).await.unwrap_err(),
        "SESSION_INDEX_NOT_READY"
    );
    index.reconcile(None).unwrap();
    assert_eq!(
        search(ids).await.unwrap()["hits"].as_array().unwrap().len(),
        3
    );
}

#[tokio::test]
async fn cli_missing_index_commit_recovers_from_the_transcript() {
    let (temp, index, _) = fixture(&["zirconium"]);
    fs::remove_file(temp.path().join("index/meta.json")).unwrap();
    let page = index
        .history(
            serde_json::from_value(json!({"owner":"user","allowed":["session-0000"],
        "scope":{"agentId":"agent","workspaceId":"p"},"query":"zirconium"}))
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(page["hits"][0]["sessionId"], "session-0000");
}

#[tokio::test]
async fn cli_rewound_empty_jsonl_keeps_title_and_has_no_body_hits() {
    let (temp, index, mut meta) = fixture(&["zirconium"]);
    meta[0]["title"] = json!("zirconium");
    write_metadata(temp.path(), &meta);
    let path = temp.path().join("sessions-v2/session-0000.jsonl");
    v2_fixture::write(&path, "").unwrap();
    index.reconcile(None).unwrap();
    index.reconcile(None).unwrap();
    let search = |scope: Value| {
        index.history(
            serde_json::from_value(json!({"owner":"user","allowed":["session-0000"],
        "scope":scope,"query":"zirconium"}))
            .unwrap(),
        )
    };
    let workspace = json!({"agentId":"agent","workspaceId":"p"});
    let page = search(workspace.clone()).await.unwrap();
    assert_eq!(page["coverage"], "indexed");
    assert_eq!(page["hits"][0]["titleMatched"], true);
    assert_eq!(page["hits"][0]["chunks"], json!([]));
    let body = search(json!({"agentId":"agent","workspaceId":"p","sessionId":"session-0000"}))
        .await
        .unwrap();
    assert_eq!(body["coverage"], "indexed");
    assert_eq!(body["hits"], json!([]));
    v2_fixture::write(
        path,
        "{\"id\":\"new\",\"role\":\"user\",\"content\":\"zirconium\"}\n",
    )
    .unwrap();
    assert_eq!(
        search(workspace).await.unwrap_err(),
        "SESSION_INDEX_NOT_READY"
    );
}

#[test]
fn cli_and_get_use_the_same_visible_evidence_and_readable_ids() {
    let rows: Vec<Value> = serde_json::from_str(include_str!(
        "../../../src/shared/fixtures/session-history-evidence.json"
    ))
    .unwrap();
    for row in rows {
        let message = &row["message"];
        let (text, _) = super::history::project(message, None, 0);
        assert_eq!(text, row["visible"].as_str().unwrap_or(""), "{message}");
        assert_eq!(
            super::history::damaged(message),
            row["damaged"] == true,
            "{message}"
        );
    }
}

#[tokio::test]
async fn cli_v2_tail_matches_cold_read_and_recovers_after_repair() {
    use std::io::Write;
    let (temp, index, _) = fixture(&["upgrade"]);
    let file = temp.path().join("sessions-v2/session-0000.jsonl");
    let append = |text: &str| {
        fs::OpenOptions::new()
            .append(true)
            .open(&file)
            .unwrap()
            .write_all(text.as_bytes())
            .unwrap()
    };
    let request = |query: &str| {
        serde_json::from_value(json!({"owner":"owner",
        "allowed":["session-0000"],"scope":{"agentId":"a","workspaceId":"p"},"query":query}))
        .unwrap()
    };
    let open = |dir: &str| {
        let engine =
            Arc::new(SessionIndex::new(temp.path().join(dir), temp.path().to_path_buf()).unwrap());
        engine.reconcile(None).unwrap();
        engine
    };
    let next = v2_fixture::delta(
        2,
        r#"{"id":"reply","role":"assistant","content":"rollback"}"#,
    );
    append(&next[..next.len() - 2]);
    index.reconcile(None).unwrap();
    let page = index.history(request("upgrade")).await.unwrap();
    assert_eq!(page["coverage"], "partial");
    assert_eq!(page["warnings"][0], "HISTORY_UNREADABLE");
    assert_eq!(
        page,
        open("cold-bad").history(request("upgrade")).await.unwrap()
    );
    append("}\n");
    index.reconcile(None).unwrap();
    let query = "upgrade rollback";
    let page = index.history(request(query)).await.unwrap();
    assert_eq!(page["coverage"], "indexed", "{page}");
    assert_eq!(page["hits"][0]["chunks"][1]["messageId"], "reply");
    assert_eq!(page, open("cold").history(request(query)).await.unwrap());
    drop(index);
    let index = open("index");
    assert_eq!(page, index.history(request(query)).await.unwrap());
    append(&v2_fixture::delta(
        3,
        r#"{"id":"end","role":"user","content":"azurite"}"#,
    ));
    assert_eq!(index.reconcile(None).unwrap().rebuilt, 1);
    assert_eq!(
        index.history(request("azurite")).await.unwrap()["hits"][0]["chunks"][0]["messageId"],
        "end"
    );
    append("broken");
    assert_eq!(
        index.history(request("azurite")).await.unwrap_err(),
        "SESSION_INDEX_NOT_READY"
    );
    index.reconcile(None).unwrap();
    let page = index.history(request("azurite")).await.unwrap();
    assert_eq!(page["coverage"], "partial");
    assert_eq!(page["hits"][0]["chunks"][0]["messageId"], "end");
}

#[tokio::test]
async fn desktop_split_coverage_navigation_and_role_are_independent_of_title_copies() {
    let (dir, index, mut meta) = fixture(&["none", "alpha beta", "none", "none"]);
    for (i, rows) in [
        (
            0,
            vec![
                ("user", "alpha"),
                ("assistant", "beta"),
                ("user", "new alpha"),
                ("assistant", "new beta"),
            ],
        ),
        (2, vec![("user", "alpha"), ("user", "beta")]),
        (3, vec![("user", "alpha")]),
    ] {
        let id = meta[i]["id"].as_str().unwrap();
        let data = rows
            .iter()
            .enumerate()
            .map(|(n, (role, text))| {
                format!(
                    "{}\n",
                    json!({"id":format!("m-{n}"),"role":role,"content":text})
                )
            })
            .collect::<String>();
        v2_fixture::write(
            dir.path().join("sessions-v2").join(format!("{id}.jsonl")),
            data,
        )
        .unwrap();
        index.reindex_one(id);
    }
    meta[3]["title"] = json!("alpha beta");
    meta[0]["favorite"] = json!(true);
    write_metadata(dir.path(), &meta);
    let mut req = request("alpha beta", 1);
    req.filters.relevant = true;
    let page = index.start_search("main", req.clone()).await.unwrap();
    assert_eq!(
        page.hits
            .iter()
            .map(|h| h.session_id.as_str())
            .collect::<Vec<_>>(),
        vec!["session-0001", "session-0000", "session-0003"]
    );
    assert!(page.hits[2].message_id.is_none());
    assert_eq!(page.hits[1].evidence.len(), 2);
    assert_eq!(page.hits[1].snippet_highlights.len(), 2);
    req.generation = 2;
    req.filters.favorite = true;
    req.filters.relevant = false;
    let page = index.start_search("main", req.clone()).await.unwrap();
    assert_eq!(page.total_count, 1);
    assert_eq!(page.hits[0].message_id.as_deref(), Some("m-2"));
    let selected = SessionSearchPageRequest {
        consumer_id: "overlay".into(),
        generation: 2,
        query_id: page.query_id,
        cursor: 1,
        session_id: Some("session-0000".into()),
    };
    let next = index.next_search_page("main", selected).await.unwrap();
    assert_eq!(next.hits[0].occurrence_count, Some(2));
    assert_eq!(next.hits[0].message_id.as_deref(), Some("m-0"));
    req.filters.favorite = false;
    req.filters.speaker = Some(Speaker::User);
    req.generation = 3;
    assert_eq!(
        index.start_search("main", req).await.unwrap().total_count,
        1
    );
    assert_eq!(
        index
            .start_search("main", request("\"alpha beta\"", 4))
            .await
            .unwrap()
            .total_count,
        2
    );
}

#[tokio::test]
async fn desktop_project_scope_excludes_ambiguous_legacy_and_unowned() {
    let (dir, index, mut meta) = fixture(&["needle"; 5]);
    fs::write(
        dir.path().join("projects.json"),
        json!([{"id":"one","path":"/workspace"},{"id":"two","path":"/workspace"}]).to_string(),
    )
    .unwrap();
    meta[0]["projectId"] = json!("one");
    meta[0]["agentDir"] = json!("/old");
    meta[1]["projectId"] = Value::Null;
    meta[2]["origin"] = json!({"kind":"registered-agent"});
    meta[3]["projectId"] = json!("two");
    write_metadata(dir.path(), &meta);
    let mut req = request("needle", 1);
    req.filters.all_visible = true;
    req.filters.project_id = Some("one".into());
    let page = index.start_search("main", req).await.unwrap();
    assert_eq!(page.total_count, 1);
    assert_eq!(page.hits[0].session_id, "session-0000");
}

#[tokio::test]
async fn desktop_history_prototype_counts_and_occurrences() {
    let cases: Vec<Vec<Value>> = serde_json::from_str(include_str!(
        "../../../src/shared/fixtures/desktop-history.json"
    ))
    .unwrap();
    assert_eq!(cases.len(), 23);
    let (dir, index, mut meta) = fixture(&vec!["initial"; cases.len()]);
    for (session, case) in meta.iter_mut().zip(cases) {
        session["title"] = case[0].clone();
        let mut data = String::new();
        for (number, pair) in case.iter().enumerate().skip(1) {
            for (n, role) in ["user", "assistant"].iter().enumerate() {
                data += &format!(
                    "{}\n",
                    json!({"id":format!("{role}-{number}"),"role":role,"content":pair[n]})
                );
            }
        }
        let id = session["id"].as_str().unwrap();
        v2_fixture::write(
            dir.path().join("sessions-v2").join(format!("{id}.jsonl")),
            data,
        )
        .unwrap();
    }
    write_metadata(dir.path(), &meta);
    index.reconcile(None).unwrap();
    for (generation, speaker, count) in [
        (1, None, 12),
        (2, Some(Speaker::User), 9),
        (3, Some(Speaker::Assistant), 3),
    ] {
        let mut query = request("history", generation);
        query.filters.speaker = speaker;
        let page = index.start_search("main", query).await.unwrap();
        assert_eq!(page.total_count, count);
        if generation == 1 {
            let runtime = page
                .hits
                .iter()
                .find(|h| h.title == "My Agents Runtime Review")
                .unwrap();
            assert_eq!(runtime.message_id.as_deref(), Some("assistant-7"));
            for (cursor, message) in [(0, "assistant-7"), (1, "user-3"), (0, "assistant-7")] {
                let detail = index
                    .next_search_page(
                        "main",
                        SessionSearchPageRequest {
                            consumer_id: "overlay".into(),
                            generation,
                            query_id: page.query_id.clone(),
                            cursor,
                            session_id: Some(runtime.session_id.clone()),
                        },
                    )
                    .await
                    .unwrap();
                assert_eq!(detail.hits[0].occurrence_count, Some(2));
                assert_eq!(detail.hits[0].message_id.as_deref(), Some(message));
            }
        }
    }
    let single = index
        .start_search("main", request("PACKAGING", 4))
        .await
        .unwrap();
    assert_eq!(single.total_count, 1);
    assert_eq!(single.hits[0].message_id.as_deref(), Some("assistant-7"));
    let correction = index
        .start_search("main", request("删除 回车", 5))
        .await
        .unwrap();
    assert!(correction
        .hits
        .iter()
        .any(|h| h.snippet_highlights.len() >= 2));
}

#[test]
fn preview_keeps_context_and_joins_only_real_gaps() {
    let line = "建议让删除确认框默认选中「取消」，这样连续按回车时就不会误删对话。";
    let words = ["回车".to_owned(), "删除".to_owned()];
    let preview = build_snippet(line, &words, false).unwrap();
    assert_eq!(preview, line);
    assert_eq!(highlight_matches(&preview, &words).len(), 2);
    let english = "I checked the git history and the packaging scripts. The remaining item is the session recovery path.";
    assert_eq!(
        build_snippet(english, &["history".into()], false).as_deref(),
        Some(english)
    );
    let distant = format!("😊删除{}按回车确认", "长".repeat(100));
    let preview = build_snippet(&distant, &words, false).unwrap();
    assert_eq!(preview.matches('…').count(), 1);
    assert_eq!(highlight_matches(&preview, &words)[0], [2, 4]);
    assert!(preview.ends_with("按回车确认"));
}
