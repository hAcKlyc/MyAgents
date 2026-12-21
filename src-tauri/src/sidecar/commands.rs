use super::*;

/// Atomically verify an ensured Tab owner and retire its temporary background
/// handoff owner.
#[tauri::command]
#[allow(non_snake_case)]
pub fn cmd_reconcile_session_tab_activation(
    state: tauri::State<'_, ManagedSidecarManager>,
    sessionId: String,
    tabId: String,
) -> Result<bool, String> {
    let mut manager = state.lock().map_err(|e| e.to_string())?;
    Ok(manager.reconcile_session_tab_activation(&sessionId, &tabId))
}

/// Owners identify possible targets, never whether a turn is in progress.
/// The activity projection comes from SessionEngine, including blocked turns.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SidebarActivity {
    session_id: String,
    activity: String,
}

async fn observe_activity(
    manager: &ManagedSidecarManager,
    client: &reqwest::Client,
    id: String,
) -> Option<(SidebarActivity, u64)> {
    let dispatch = manager.lock().ok()?.acquire_session_dispatch(&id).ok()??;
    let url = dispatch.url_for_path("/api/session-state").ok()?;
    let snapshot = client
        .get(url)
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?
        .json::<SidebarActivity>()
        .await
        .ok()?;
    (snapshot.session_id == id
        && matches!(
            snapshot.activity.as_str(),
            "running" | "waiting_user_action"
        ))
    .then_some((snapshot, dispatch.generation()))
}

/// A bounded read of non-Tab owners only. No process creation or history scans.
/// Recheck generation after the whole batch so replaced sessions cannot leak
/// earlier observations while a slower peer is still responding.
#[tauri::command]
pub async fn cmd_sidebar_session_activity(
    state: tauri::State<'_, ManagedSidecarManager>,
) -> Result<Vec<SidebarActivity>, String> {
    read_sidebar_activity(state.inner()).await
}

async fn read_sidebar_activity(
    manager: &ManagedSidecarManager,
) -> Result<Vec<SidebarActivity>, String> {
    use futures_util::{stream, StreamExt};

    let ids = manager
        .lock()
        .map_err(|e| e.to_string())?
        .persistent_owner_session_ids();
    if ids.is_empty() {
        return Ok(vec![]);
    }
    let client = crate::local_http::json_client(Duration::from_millis(900));
    let observations = stream::iter(ids)
        .map(|id| observe_activity(manager, &client, id))
        .buffer_unordered(8)
        .collect::<Vec<_>>()
        .await;
    // A Task may be bound to many historical Sessions. Only a live turn
    // with this exact Task owner can be annotated as winding down.
    let stopping = crate::task_scheduler::get_task_scheduler()
        .execution_projections_snapshot()
        .await
        .into_iter()
        .filter(|(_, projection)| {
            projection.state == crate::task_scheduler::TaskExecutionState::Stopping
        })
        .map(|(id, _)| SidecarOwner::Task(id))
        .collect::<Vec<_>>();
    let manager = manager.lock().map_err(|e| e.to_string())?;
    Ok(observations
        .into_iter()
        .flatten()
        .filter_map(|(row, generation)| current_activity(&manager, row, generation, &stopping))
        .collect())
}

fn current_activity(
    manager: &SidecarManager,
    mut row: SidebarActivity,
    generation: u64,
    stopping: &[SidecarOwner],
) -> Option<SidebarActivity> {
    if !manager.is_live(&row.session_id, generation)
        || !manager.session_has_persistent_owners(&row.session_id)
    {
        return None;
    }
    if row.activity == "running"
        && stopping
            .iter()
            .any(|owner| manager.session_has_exact_owner(&row.session_id, owner))
    {
        row.activity = "stopping".into();
    }
    Some(row)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::get, Json, Router};

    #[test]
    fn stopping_requires_the_matching_task_and_current_generation() {
        let manager = create_sidecar_manager();
        let mut manager = manager.lock().unwrap();
        let owner = SidecarOwner::Task("active".into());
        manager.insert_test_ready_frontend_sidecar("s", 12345, owner.clone());
        let generation = manager
            .acquire_session_dispatch("s")
            .unwrap()
            .unwrap()
            .generation();
        let row = || SidebarActivity {
            session_id: "s".into(),
            activity: "running".into(),
        };
        assert!(current_activity(&manager, row(), generation + 1, &[]).is_none());
        assert_eq!(
            current_activity(
                &manager,
                row(),
                generation,
                &[SidecarOwner::Task("old".into())]
            )
            .unwrap()
            .activity,
            "running"
        );
        assert_eq!(
            current_activity(&manager, row(), generation, &[owner])
                .unwrap()
                .activity,
            "stopping"
        );
    }

    #[tokio::test]
    async fn sidebar_only_reports_confirmed_activity_for_the_matching_owner() {
        let manager = create_sidecar_manager();
        let mut servers = vec![];
        for (id, response_id, activity, owner) in [
            (
                "background",
                "background",
                "running",
                SidecarOwner::BackgroundCompletion("background".into()),
            ),
            (
                "waiting",
                "waiting",
                "waiting_user_action",
                SidecarOwner::Agent("peer".into()),
            ),
            (
                "scheduled",
                "scheduled",
                "idle",
                SidecarOwner::Task("task".into()),
            ),
            (
                "rebound",
                "other",
                "running",
                SidecarOwner::Goal("goal".into()),
            ),
            ("tab", "tab", "running", SidecarOwner::Tab("tab".into())),
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            manager.lock().unwrap().insert_test_ready_frontend_sidecar(
                id,
                listener.local_addr().unwrap().port(),
                owner,
            );
            let router = Router::new().route(
                "/api/session-state",
                get(move || async move {
                    Json(serde_json::json!({"sessionId":response_id,"activity":activity}))
                }),
            );
            servers.push(tauri::async_runtime::spawn(async move {
                axum::serve(listener, router).await.unwrap()
            }));
        }
        let mut rows = read_sidebar_activity(&manager).await.unwrap();
        rows.sort_by(|a, b| a.session_id.cmp(&b.session_id));
        assert_eq!(
            serde_json::to_value(rows).unwrap(),
            serde_json::json!([
                {"sessionId":"background","activity":"running"},
                {"sessionId":"waiting","activity":"waiting_user_action"}
            ])
        );
        for server in servers {
            server.abort();
        }
    }
}
