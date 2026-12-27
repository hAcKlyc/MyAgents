//! Rebuildable processing of TaskStore intents, independent from business ticks.
use super::{notification::*, *};
use crate::im::{
    channel_handoff::channel_owner, primary_session,
    task_notification, ManagedAgents, ManagedImBots,
};
use crate::inbox::{deliver::{prepare_existing_delivery, DeliverOutcome}, PendingInboxMessage};
use crate::sidecar::ManagedSidecarManager;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::Manager;

pub fn after_commit(task: &Task, event: Option<&NotificationDelivery>) {
    let Some(event) = event else {
        return;
    };
    let Some(handle) = crate::logger::get_app_handle() else {
        return;
    };
    if event.policy.desktop {
        let navigation = event
            .execution_session_id
            .as_ref()
            .and_then(|id| {
                crate::notification::NotificationNavigation::for_session(
                    None,
                    id.clone(),
                    task.workspace_path.clone(),
                )
            })
            .or_else(|| {
                Some(crate::notification::NotificationNavigation::for_task(
                    task.id.clone(),
                ))
            });
        crate::notification::show_with_navigation_target_and_badge(
            &handle,
            &event.title,
            &event.result.chars().take(180).collect::<String>(),
            navigation,
            Some(crate::notification_badge::NotificationBadgeIncrement {
                id: format!("task-notification:{}", event.id),
                source: "task-center".into(),
                created_at: event.created_at,
                target: crate::notification_badge::NotificationBadgeTarget::TaskCenter {
                    task_id: Some(task.id.clone()),
                },
            }),
        );
    }
}

pub fn start(app: tauri::AppHandle) {
    static STARTED: AtomicBool = AtomicBool::new(false);
    if STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let mut tick = tokio::time::interval(std::time::Duration::from_secs(5));
        loop {
            tick.tick().await;
            let Some(store) = get_task_store() else {
                continue;
            };
            for due in store.due_notifications(now_ms()).await {
                if let Err(error) = process(&app, store, &due).await {
                    crate::ulog_warn!(
                        "[task-notification] task={} delivery={} {}",
                        due.task_id,
                        due.delivery_id,
                        error
                    );
                }
            }
        }
    });
}

/// Keep only the identifiers needed to recheck a candidate under the write lock.
/// No Task bodies, results or prepared messages survive the scan.
pub(super) struct DueNotification {
    task_updated_at: i64,
    task_id: String,
    pub(super) delivery_id: String,
    attempt_id: Option<String>,
}

impl NotificationDelivery {
    fn due(&self, now: i64) -> bool {
        match self.state {
            DeliveryState::Preparing | DeliveryState::Sending => {
                now.saturating_sub(self.updated_at) > 360_000
            }
            DeliveryState::Waiting | DeliveryState::Prepared if self.attempt_id.is_some() => {
                now.saturating_sub(self.updated_at) > 30_000
            }
            DeliveryState::Waiting | DeliveryState::Prepared => self.retry_at.is_none_or(|at| at <= now),
            _ => false,
        }
    }

    fn finish_attempt(&mut self, state: DeliveryState, error: Option<String>) {
        self.state = if state == DeliveryState::Waiting && self.prepared_text.is_some() {
            DeliveryState::Prepared
        } else {
            state
        };
        self.error = error;
        self.attempt_id = None;
        self.retry_at = (state == DeliveryState::Waiting).then(|| now_ms() + 30_000);
    }
}

impl TaskStore {
    pub(super) async fn due_notifications(&self, now: i64) -> Vec<DueNotification> {
        let inner = self.inner.read().await;
        let mut due = Vec::new();
        for task in inner.values().filter(|task| !task.deleted) {
            for record in task.notification_deliveries.iter().filter(|d| d.due(now)) {
                due.push(DueNotification {
                    task_updated_at: task.updated_at,
                    task_id: task.id.clone(),
                    delivery_id: record.id.clone(),
                    attempt_id: record.attempt_id.clone(),
                });
            }
        }
        drop(inner);
        // Preserve list() order and per-task delivery order, sorting only due work.
        due.sort_by_key(|item| std::cmp::Reverse(item.task_updated_at));
        due
    }

    pub(super) async fn claim_notification(
        &self,
        due: &DueNotification,
    ) -> Result<NotificationDelivery, String> {
        self.mutate_notification(&due.task_id, &due.delivery_id, due.attempt_id.as_deref(), |d| {
            if d.attempt_id != due.attempt_id || !d.due(now_ms()) {
                return Err("Notification already advanced".into());
            }
            if matches!(d.state, DeliveryState::Preparing | DeliveryState::Sending) {
                d.finish_attempt(
                    DeliveryState::Unknown,
                    Some("Session admission was not confirmed; inspect the destination before resending".into()),
                );
            } else if d.attempt_id.is_some() {
                d.finish_attempt(
                    DeliveryState::Waiting,
                    Some("Notification processing interrupted before admission; will retry".into()),
                );
            } else {
                d.state = DeliveryState::Waiting;
                d.prepared_text = None;
                d.attempt_id = Some(Uuid::new_v4().to_string());
            }
            Ok(())
        }).await
    }
}

async fn finish(
    store: &TaskStore,
    task_id: &str,
    d: &NotificationDelivery,
    state: DeliveryState,
    error: Option<String>,
) -> Result<(), String> {
    store
        .mutate_notification(task_id, &d.id, d.attempt_id.as_deref(), |current| {
            if current.state != d.state
                && !(d.state == DeliveryState::Waiting && current.state == DeliveryState::Preparing)
            {
                return Err("Notification already advanced".into());
            }
            current.finish_attempt(state, error);
            Ok(())
        })
        .await
        .map(|_| ())
}

async fn process(
    app: &tauri::AppHandle,
    store: &TaskStore,
    due: &DueNotification,
) -> Result<(), String> {
    let task_id = &due.task_id;
    let mut d = store.claim_notification(due).await?;
    if d.attempt_id.is_none() {
        // Recovery was persisted. No external admission on this tick.
        return Ok(());
    }
    let outcome = if let Some(project_id) = d.primary_workspace_id.as_deref() {
        deliver_primary(app, store, task_id, &d, project_id).await
    } else {
        return process_im(app, store, task_id, &mut d).await;
    };
    settle_admission(store, task_id, &d, outcome).await
}

async fn process_im(app: &tauri::AppHandle, store: &TaskStore, task_id: &str, d: &mut NotificationDelivery) -> Result<(), String> {
    let agents = app.try_state::<ManagedAgents>();
    let bots = app.try_state::<ManagedImBots>();
    if d.target.is_none() {
        let target = match task_notification::resolve_target(
            d.policy.im.as_ref().unwrap_or(&NotificationTarget::Off),
            agents.as_deref(),
            bots.as_deref(),
        )
        .await
        {
            Ok(Some(target)) => target,
            Ok(None) => {
                return finish(
                    store,
                    task_id,
                    d,
                    DeliveryState::Waiting,
                    Some("Waiting for a private conversation in the selected scope".into()),
                )
                .await
            }
            Err(error) => {
                let state = if error.contains("offline") {
                    DeliveryState::Waiting
                } else {
                    DeliveryState::Failed
                };
                return finish(store, task_id, d, state, Some(error)).await;
            }
        };
        let channel = match task_notification::channel(&target.channel_id) {
            Ok(channel) => channel,
            Err(error) => return finish(store, task_id, d, DeliveryState::Failed, Some(error)).await,
        };
        let expected_owner = match d.policy.im.as_ref() {
            Some(NotificationTarget::RecentPrivate {
                target: RecentPrivate::Agent { agent_id },
            }) => Some(agent_id.clone()),
            _ => d.policy.channel_owner.clone(),
        };
        if channel.agent_id != expected_owner {
            return finish(
                store,
                task_id,
                d,
                DeliveryState::Failed,
                Some("Channel ownership changed".into()),
            )
            .await;
        }
        *d = store
            .mutate_notification(task_id, &d.id, d.attempt_id.as_deref(), |d| {
                d.target = Some(target);
                d.agent_id = channel.agent_id;
                Ok(())
            })
            .await?;
    }
    let address = d.target.as_ref().ok_or("Missing target")?;
    let channel = match task_notification::channel(&address.channel_id) {
        Ok(channel) => channel,
        Err(error) => return finish(store, task_id, d, DeliveryState::Failed, Some(error)).await,
    };
    if channel.agent_id != d.agent_id {
        return finish(
            store,
            task_id,
            d,
            DeliveryState::Failed,
            Some("Channel ownership changed".into()),
        )
        .await;
    }
    let owner = match channel_owner(agents.as_deref(), bots.as_deref(), &address.channel_id).await {
        Ok(owner) => owner,
        Err(error) => return finish(store, task_id, d, DeliveryState::Waiting, Some(error)).await,
    };
    if let Some(agent_id) = d.agent_id.as_deref() {
        if primary_session::primary_peer_session(agent_id, &address.channel_id, &address.session_key).is_some() {
            // Publishing synchronizes the router, which may take the same peer
            // fence used for handoff below. It must happen before that fence.
            if let Err(error) = primary_session::ensure_primary_session(app, agent_id).await {
                return finish(store, task_id, d, DeliveryState::Waiting, Some(error)).await;
            }
        }
    }
    let manager = app.state::<ManagedSidecarManager>();
    let outcome = owner.deliver_notification(app, manager.inner(), store, task_id, d).await;
    settle_admission(store, task_id, d, outcome).await
}

async fn settle_admission(store: &TaskStore, task_id: &str, d: &NotificationDelivery, outcome: Result<Option<DeliverOutcome>, String>) -> Result<(), String> {
    match outcome {
        Ok(None | Some(DeliverOutcome::Delivered { .. })) => Ok(()),
        Ok(Some(DeliverOutcome::Unconfirmed { reason })) => finish(store, task_id, d, DeliveryState::Unknown, Some(reason)).await,
        Ok(Some(DeliverOutcome::Rejected { reason })) if reason == "PRIMARY_CHANGED" => {
            finish(store, task_id, d, DeliveryState::Waiting, Some(reason)).await
        }
        Ok(Some(DeliverOutcome::DeliveryFailed { reason } | DeliverOutcome::Rejected { reason }))
            if d.primary_workspace_id.is_some() && matches!(reason.as_str(), "TARGET_PREPARATION_FAILED" | "TARGET_GENERATION_CHANGED") => {
                finish(store, task_id, d, DeliveryState::Waiting, Some(reason)).await
            }
        Ok(Some(DeliverOutcome::SessionNotFound)) if d.primary_workspace_id.is_some() => {
            finish(store, task_id, d, DeliveryState::Waiting, Some("Primary chat changed during startup".into())).await
        }
        Ok(Some(outcome)) => {
            finish(
                store,
                task_id,
                d,
                DeliveryState::Failed,
                Some(format!("Notification admission failed: {outcome:?}")),
            )
            .await
        }
        Err(error) => finish(store, task_id, d, DeliveryState::Waiting, Some(error)).await,
    }
}

async fn deliver_primary(app: &tauri::AppHandle, store: &TaskStore, task_id: &str, d: &NotificationDelivery, project_id: &str) -> Result<Option<DeliverOutcome>, String> {
    let Some(agent) = primary_session::primary_agent_for_project(project_id).filter(|agent| Some(&agent.id) == d.agent_id.as_ref() && d.policy.matches_primary(agent)) else {
        return Ok(Some(DeliverOutcome::Rejected { reason: PRIMARY_UNAVAILABLE.into() }));
    };
    if paired_delivery(store, task_id, d).await.is_some_and(|peer| {
        matches!(peer.state, DeliveryState::Waiting | DeliveryState::Prepared)
            && task_notification::may_target_primary(&agent, &peer)
    }) {
        // The configured IM leg gets to admit a shared Session, so its single
        // reply retains the existing channel delivery ownership even after reconnect.
        return Err("Waiting for the IM route that may share this main chat".into());
    }
    let session_id = primary_session::ensure_primary_session(app, &agent.id).await?;
    let workspace = crate::session_metadata::persisted_session_workspace(&session_id).ok_or("Primary chat workspace is unavailable")?;
    let manager = app.state::<ManagedSidecarManager>();
    deliver_result_to_session(app, manager.inner(), store, task_id, d, &session_id, workspace.agent_dir.into()).await
}

async fn paired_delivery(store: &TaskStore, task_id: &str, delivery: &NotificationDelivery) -> Option<NotificationDelivery> {
    let peer_id = delivery.paired_delivery_id.as_deref()?;
    store.get(task_id).await?.notification_deliveries.into_iter().find(|record| record.id == peer_id)
}

fn paired_admission(peer: &NotificationDelivery, session_id: &str) -> Option<DeliveryState> {
    if peer.target_session_id.as_deref() != Some(session_id) {
        return None;
    }
    match peer.state {
        DeliveryState::Preparing | DeliveryState::Sending => Some(DeliveryState::Waiting),
        // A binding may have changed after a local-only turn. Its receipt
        // does not establish IM handoff or make a second turn safe to run.
        DeliveryState::HandedOff if peer.primary_workspace_id.is_some() => Some(DeliveryState::Unknown),
        DeliveryState::Sent | DeliveryState::HandedOff => Some(DeliveryState::HandedOff),
        DeliveryState::Unknown | DeliveryState::Partial => Some(DeliveryState::Unknown),
        _ => None,
    }
}

/// Called by the Channel owner only for the exact execution peer. Persist
/// sending before platform I/O. A crash after this point is never retryable
/// without an explicit user action, even if the receipt write failed.
pub(crate) async fn deliver_execution_text<F, Fut>(
    store: &TaskStore,
    task_id: &str,
    delivery: &NotificationDelivery,
    session_id: &str,
    target: &crate::im::channel_messaging::ChannelTarget,
    mode: crate::im::types::ChannelDeliveryMode,
    send: F,
) -> Result<(), String>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<
        Output = Result<
            crate::im::channel_send::SendProgress,
            (crate::im::channel_send::SendProgress, String),
        >,
    >,
{
    let attempt = delivery
        .attempt_id
        .as_deref()
        .ok_or("Missing notification attempt")?;
    let claimed = store
        .mutate_notification(task_id, &delivery.id, Some(attempt), |d| {
            if d.state != DeliveryState::Waiting
                || d.primary_workspace_id.is_some()
                || d.execution_session_id.as_deref() != Some(session_id)
                || d.target != delivery.target
                || d.target
                    .as_ref()
                    .is_none_or(|a| a.channel_id != target.channel_id)
                || !matches!(
                    d.policy.im,
                    Some(
                        NotificationTarget::Conversation { .. }
                            | NotificationTarget::RecentPrivate { .. }
                    )
                )
            {
                return Err("Notification ownership changed".into());
            }
            d.target_session_id = Some(session_id.to_owned());
            d.retry_at = None;
            d.error = None;
            d.accepted_parts = 0;
            d.message_ids.clear();
            let key = receipt_key(target, &d.result);
            if let Some(receipt) = std::mem::take(&mut d.explicit_sends).into_iter().find(|r| {
                r.key == key
                    && matches!(
                        r.state,
                        DeliveryState::Sent | DeliveryState::Partial | DeliveryState::Unknown
                    )
            }) {
                d.state = receipt.state;
                d.message_ids = receipt.ids;
                d.accepted_parts = receipt.accepted;
            } else if !mode.allows_automatic()
                && !matches!(d.policy.source.as_deref(), Some("explicit" | "current"))
            {
                // An inherited or implicit conversational default cannot authorize
                // automatic transmission on a tools-only channel.
                d.state = DeliveryState::Suppressed;
                d.error =
                    Some("Tool-only channel requires an explicit task notification target".into());
            } else if matches!(d.result.trim(), "" | "NO_REPLY" | "<NO_REPLY>") {
                d.state = DeliveryState::Suppressed;
            } else {
                d.state = DeliveryState::Sending;
            }
            if d.state != DeliveryState::Sending {
                d.attempt_id = None;
            }
            Ok(())
        })
        .await?;
    if claimed.state != DeliveryState::Sending {
        return Ok(());
    }

    let result = send().await;
    let state = text_delivery_state(&result);
    let (progress, error) = match result {
        Ok(progress) if progress.accepted > 0 => (progress, None),
        Ok(progress) => (progress, Some("No platform acceptance".to_string())),
        Err((progress, error)) => (progress, Some(error)),
    };
    store
        .mutate_notification(task_id, &delivery.id, Some(attempt), |d| {
            if d.state != DeliveryState::Sending {
                return Err("Notification already settled".into());
            }
            d.state = state;
            d.attempt_id = None;
            d.accepted_parts = progress.accepted;
            d.message_ids = progress.ids;
            d.error = error;
            Ok(())
        })
        .await?;
    Ok(())
}

pub(crate) async fn deliver_result_to_session(
    app: &tauri::AppHandle, manager: &ManagedSidecarManager, store: &TaskStore, task_id: &str,
    delivery: &NotificationDelivery, session_id: &str, workspace_path: PathBuf,
) -> Result<Option<DeliverOutcome>, String> {
    let attempt = delivery.attempt_id.as_deref().ok_or("Missing notification attempt")?;
    let primary_only = delivery.primary_workspace_id.is_some();
    let paired = paired_delivery(store, task_id, delivery).await.and_then(|peer| paired_admission(&peer, session_id));
    store.mutate_notification(task_id, &delivery.id, Some(attempt), |d| {
        if d.state != DeliveryState::Waiting { return Err("Notification is no longer waiting".into()); }
        d.state = paired.unwrap_or(DeliveryState::Preparing);
        d.target_session_id = Some(session_id.to_string());
        if let Some(state) = paired {
            d.attempt_id = None;
            d.retry_at = (state == DeliveryState::Waiting).then(|| now_ms() + 5_000);
            d.error = (state == DeliveryState::Unknown).then(|| "The shared Session may already have accepted the paired notification".into());
        }
        Ok(())
    }).await?;
    if paired.is_some() {
        return Ok(None);
    }

    let mut message = PendingInboxMessage::new_request(
        delivery.execution_session_id.clone().unwrap_or_else(|| session_id.to_owned()),
        "Task result".into(), session_id.to_owned(), delivery.result.clone(), false,
    );
    message.kind = crate::inbox::InboxMessageKind::Event;
    message.message_id = attempt.to_string();
    let status_only = !delivery.events.iter().any(|event| event == "execution");
    message.session_event = Some(serde_json::json!({
        "version":1,"type":"task.result","eventId":attempt,"createdAt":chrono::Utc::now().to_rfc3339(),
        "sourceSessionId":delivery.execution_session_id,"targetSessionId":session_id,
        "taskId":task_id,"deliveryId":delivery.id,"attemptId":attempt,
        "conversation":delivery.target,"primaryOnly":primary_only,"title":delivery.title,"payload":delivery.result,
        "statusOnly":status_only,"sameSession":delivery.execution_session_id.as_deref() == Some(session_id)
    }));
    Ok(Some(match prepare_existing_delivery(app, manager, message, workspace_path).await {
        Ok(prepared) => prepared.admit(app, None, || {
            if let Some(project_id) = delivery.primary_workspace_id.as_deref() {
                let agent = primary_session::primary_agent_for_project(project_id);
                if !agent.is_some_and(|agent| Some(&agent.id) == delivery.agent_id.as_ref()
                    && delivery.policy.matches_primary(&agent)
                    && agent.primary_session_id.as_deref() == Some(session_id)) {
                    return Err("PRIMARY_CHANGED".into());
                }
            }
            Ok(())
        }).await,
        Err(outcome) => outcome,
    }))
}

#[tokio::test]
async fn lost_drain_ack_never_reopens_a_task_result_for_automatic_retry() {
    ensure_test_docs_root();
    let dir = tempfile::tempdir().unwrap();
    let store = TaskStore::new(dir.path().join("data"));
    for receipt_first in [true, false] {
        let mut task = store.create_direct(super::tests::sample_direct_input(dir.path())).await.unwrap();
        task.notification = Some(NotificationConfig {
            im: Some(NotificationTarget::RecentPrivate {
                target: RecentPrivate::Agent { agent_id: "fixture".into() },
            }),
            ..Default::default()
        });
        record_event(&mut task, None, Some(("result", Some("session"))));
        let d = task.notification_deliveries.last_mut().unwrap();
        d.state = DeliveryState::Preparing;
        d.attempt_id = Some("attempt".into());
        d.target_session_id = Some("target".into());
        let delivery = d.clone();
        let id = task.id.clone();
        store.inner.write().await.insert(id.clone(), task);
        let receipt = || store.settle_notification_preparation(
            &id, &delivery.id, "attempt", "target",
            PreparationReceipt { outcome: Some("handed-off"), text: None, error: None },
        );
        if receipt_first {
            receipt().await.unwrap();
        }
        let outcome = DeliverOutcome::Unconfirmed { reason: "response lost".into() };
        let lost = settle_admission(&store, &id, &delivery, Ok(Some(outcome))).await;
        if receipt_first {
            assert!(lost.is_err());
        } else {
            lost.unwrap();
            assert!(receipt().await.is_err());
        }
        let saved = store.get(&id).await.unwrap();
        let expected = if receipt_first { DeliveryState::HandedOff } else { DeliveryState::Unknown };
        assert_eq!(saved.notification_deliveries[0].state, expected);
        assert!(store.operate_notification(&id, &delivery.id, "retry").await.is_err());
        assert_eq!(store.operate_notification(&id, &delivery.id, "resend").await.is_ok(), !receipt_first);
    }
}
