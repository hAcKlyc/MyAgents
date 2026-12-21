//! Opt in after npm run build:assets with cargo test --lib task_cli_smoke -- --ignored.
//! Exercise the built CLI and Session Sidecar against real Task routes. Only the
//! desktop identity is stubbed. Never run a model or touch the developer's store.
use super::*;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires built Node assets"]
async fn task_cli_smoke() {
    let Ok(scratch) = std::env::var("MYAGENTS_TASK_SMOKE_HOME") else {
        let temp = tempfile::tempdir().unwrap();
        let status = crate::process_cmd::new(std::env::current_exe().unwrap())
            .args(["--ignored", "task_cli_smoke", "--nocapture"])
            .env("MYAGENTS_TASK_SMOKE_HOME", temp.path())
            .env("HOME", temp.path())
            .env("USERPROFILE", temp.path())
            .env_remove("MYAGENTS_TASK_DOCS_ROOT")
            .status()
            .unwrap();
        assert!(status.success());
        return;
    };
    let home = std::path::PathBuf::from(scratch);
    assert_eq!(dirs::home_dir().unwrap(), home);
    let data = home.join(".myagents");
    std::fs::create_dir(&data).unwrap();
    task::set_task_store(Arc::new(task::TaskStore::new(data.clone())));
    let app = Router::new()
        .route(
            "/api/session/history-context",
            post(|| async {
                Json(serde_json::json!({"ok":true,"sessionId":"source-session","binding":null}))
            }),
        )
        .route("/api/task/create-direct", post(task_create_direct_handler))
        .route("/api/task/list", get(task_list_handler))
        .route("/api/task/get", get(task_get_handler))
        .route("/api/cron/stop", post(stop_cron_handler))
        .route("/api/task/update", post(task_update_handler))
        .route("/api/task/run", post(task_run_handler))
        .route("/api/task/rerun", post(task_rerun_handler))
        .route("/api/task/update-status", post(task_update_status_handler))
        .route("/api/task/runs", get(task_runs_handler))
        .route(
            "/api/task/trigger/validate",
            post(task_trigger_validate_handler),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let service = tauri::async_runtime::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let status = crate::process_cmd::new("node")
        .args(["../scripts/task-automation-smoke.mjs", &port.to_string()])
        .status()
        .unwrap();
    service.abort();
    assert!(status.success());
    let reopened = task::TaskStore::new(data);
    let rows = reopened.list(Default::default()).await;
    assert!(rows.len() >= 3);
    assert!(rows.iter().all(|task| task.execution_count == 0));
}
