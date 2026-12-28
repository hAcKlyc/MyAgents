use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;

use crate::config_io::with_config_lock;
use crate::cron_task::normalize_path;
use crate::im::channel_messaging::{resolve_scope, ScopeRequest};
use crate::im::types::{
    AgentConfigRust, AgentWorkspaceMode, HeartbeatConfig, MemoryAutoUpdateConfig,
};
use crate::im::{ManagedAgents, ManagedImBots};
use crate::sidecar::{self, ManagedSidecarManager, SidecarOwner};
#[cfg(test)]
use crate::utils::bom::strip_bom;
use crate::utils::system_reminder::{leading_system_reminder_kind, strip_leading_system_reminder};
use crate::{ulog_info, ulog_warn};
use chrono::{DateTime, Timelike, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tokio::sync::Mutex;

pub const SCAN_CADENCE_MINUTES: u32 = 30;
const IDLE_COOLDOWN_MINUTES: i64 = 30;
const ACTIVE_SESSION_LOOKBACK_DAYS: i64 = 7;
const MEMORY_UPDATE_HTTP_TIMEOUT_SECS: u64 = 61 * 60;
const MANAGED_AUTO_UPDATE_NAME: &str = "Memory Auto-Update";
// This managed row is only a scheduler dispatcher. `NewSession` is the
// existing Task schema's non-fixed-binding shape; `uses_session_engine`
// excludes this managed kind, so execution still updates existing Sessions
// one by one and never creates a dispatcher Session.
const MANAGED_AUTO_UPDATE_RUN_MODE: crate::task::TaskRunMode = crate::task::TaskRunMode::NewSession;
const MANAGED_AUTO_UPDATE_PROMPT: &str =
    "System-managed memory auto-update dispatcher. This Task is hidden from ordinary UI.";

static IN_FLIGHT_WORKSPACES: LazyLock<Mutex<HashSet<String>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));
static CONFIGURE_LIFECYCLES: LazyLock<crate::keyed_lifecycle::KeyedLifecycleRegistry> =
    LazyLock::new(crate::keyed_lifecycle::KeyedLifecycleRegistry::new);

fn managed_task_session_shape_drifted(task: &crate::task::Task) -> bool {
    task.run_mode != Some(MANAGED_AUTO_UPDATE_RUN_MODE) || task.preselected_session_id.is_some()
}

async fn normalize_managed_task_session_shape(
    store: &std::sync::Arc<crate::task::TaskStore>,
    task: &crate::task::Task,
) -> Result<crate::task::Task, String> {
    if !managed_task_session_shape_drifted(task) {
        return Ok(task.clone());
    }
    store
        .update(crate::task::TaskUpdateInput {
            id: task.id.clone(),
            run_mode: Some(MANAGED_AUTO_UPDATE_RUN_MODE),
            preselected_session_id: Some(String::new()),
            ..Default::default()
        })
        .await
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigureMemoryAutoUpdateTaskResult {
    pub enabled: bool,
    pub task_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigureMemoryAutoUpdateTaskRequest {
    pub agent_id: String,
    pub workspace_path: String,
    #[serde(default)]
    pub memory_auto_update: Option<MemoryAutoUpdateConfig>,
    #[serde(default)]
    pub heartbeat: Option<HeartbeatConfig>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MemoryAutoUpdateBatchSummary {
    pub checked_sessions: u32,
    pub eligible_sessions: u32,
    pub updated: u32,
    pub skipped_recent_input: u32,
    pub skipped_busy: u32,
    pub skipped_inactive: u32,
    pub skipped_no_threshold: u32,
    pub skipped_min_interval: u32,
    pub skipped_duplicate: u32,
    pub failed: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scan_error: Option<&'static str>,
    pub completed_at: String,
    #[serde(skip)]
    pub termination_unconfirmed: bool,
}

pub struct ManagedMemoryAutoUpdateOutcome {
    pub success: bool,
    pub scan_error: Option<&'static str>,
    pub termination_unconfirmed: bool,
    pub output_text: String,
}

#[derive(Debug)]
struct DiskMemoryAutoUpdateAgent {
    request: ConfigureMemoryAutoUpdateTaskRequest,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionMeta {
    id: String,
    #[serde(default)]
    agent_dir: Option<String>,
    #[serde(default)]
    last_active_at: Option<String>,
    // Project ownership distinguishes an absent ID from an explicit null.
    #[serde(flatten)]
    other: serde_json::Map<String, Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MessageLine {
    #[serde(default)]
    role: Option<String>,
    #[serde(default)]
    content: Option<Value>,
    #[serde(default)]
    timestamp: Option<String>,
    #[serde(default, alias = "created_at")]
    created_at: Option<String>,
    #[serde(default)]
    attachments: Option<Value>,
}

#[derive(Debug, Default)]
struct SessionJsonlAnalysis {
    query_count: u32,
    last_human_user_at: Option<DateTime<Utc>>,
    last_memory_update_at: Option<DateTime<Utc>>,
}

#[derive(Debug)]
struct SessionCandidate {
    id: String,
    owner: MemoryUpdateOwner,
}

#[derive(Debug, PartialEq, Eq)]
enum MemoryUpdateOwner {
    Personal,
    TeamPrimary,
    TeamPeer(String),
}

#[derive(Debug)]
struct MemoryUpdateWorkspace {
    agent_id: String,
    workspace_path: String,
    project_id: Option<String>,
    mode: AgentWorkspaceMode,
    primary_session_id: Option<String>,
}

#[derive(Debug)]
enum SessionUpdateOutcome {
    Updated,
    Busy,
    Stale,
    Canceled,
    TerminationUnconfirmed(String),
    Failed(String),
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MemoryUpdateResponse {
    status: String,
    reason: Option<String>,
    #[serde(default)]
    termination_unconfirmed: bool,
}

#[derive(Debug)]
enum MemoryUpdateSidecarTarget {
    Ready(u16),
    BoundButNotReady,
    Missing,
}

struct MemoryUpdateSidecarOwnerGuard {
    manager: ManagedSidecarManager,
    session_id: String,
    owner: SidecarOwner,
    release_on_drop: bool,
}

impl MemoryUpdateSidecarOwnerGuard {
    fn retain_for_task_stop(&mut self) {
        self.release_on_drop = false;
    }

    fn confirm_turn_settled(&mut self) {
        self.release_on_drop = true;
    }
}

impl Drop for MemoryUpdateSidecarOwnerGuard {
    fn drop(&mut self) {
        if !self.release_on_drop {
            return;
        }
        sidecar::schedule_release_session_sidecar(
            self.manager.clone(),
            self.session_id.clone(),
            self.owner.clone(),
        );
    }
}

struct WorkspaceInflightGuard {
    key: String,
}

impl WorkspaceInflightGuard {
    async fn acquire(workspace_path: &str) -> Option<Self> {
        let key = normalize_path(workspace_path);
        let mut guard = IN_FLIGHT_WORKSPACES.lock().await;
        if guard.contains(&key) {
            return None;
        }
        guard.insert(key.clone());
        Some(Self { key })
    }

    async fn release(self) {
        let mut guard = IN_FLIGHT_WORKSPACES.lock().await;
        guard.remove(&self.key);
    }
}

fn authoritative_configure_request(
    requested: ConfigureMemoryAutoUpdateTaskRequest,
    disk_agents: Vec<DiskMemoryAutoUpdateAgent>,
) -> ConfigureMemoryAutoUpdateTaskRequest {
    disk_agents
        .into_iter()
        .find(|agent| agent.request.agent_id == requested.agent_id)
        .map(|agent| agent.request)
        .unwrap_or(ConfigureMemoryAutoUpdateTaskRequest {
            agent_id: requested.agent_id,
            workspace_path: requested.workspace_path,
            memory_auto_update: None,
            heartbeat: None,
        })
}

async fn load_authoritative_configure_request(
    requested: ConfigureMemoryAutoUpdateTaskRequest,
) -> Result<ConfigureMemoryAutoUpdateTaskRequest, String> {
    tauri::async_runtime::spawn_blocking(move || {
        load_disk_memory_auto_update_agents()
            .map(|agents| authoritative_configure_request(requested, agents))
    })
    .await
    .map_err(|error| format!("memory auto-update config read task failed: {error}"))?
}

#[tauri::command]
pub async fn cmd_configure_memory_auto_update_task(
    request: ConfigureMemoryAutoUpdateTaskRequest,
) -> Result<ConfigureMemoryAutoUpdateTaskResult, String> {
    configure_memory_auto_update_task(request).await
}

pub async fn configure_memory_auto_update_task(
    request: ConfigureMemoryAutoUpdateTaskRequest,
) -> Result<ConfigureMemoryAutoUpdateTaskResult, String> {
    // The hidden Task belongs to the exact Agent. Multiple historical Agents
    // may legitimately resolve to the same Project.path, so workspace identity
    // can serialize file IO but must never select or deduplicate Agent config.
    let _configure_lifecycle = CONFIGURE_LIFECYCLES.acquire(&[&request.agent_id]).await;
    let request = load_authoritative_configure_request(request).await?;
    let store =
        crate::task::get_task_store().ok_or_else(|| "task store not initialized".to_string())?;
    let mut existing = find_managed_tasks_for_agent(&request.agent_id).await;
    existing.sort_by_key(|task| task.created_at);
    let mut keep = existing.first().cloned();

    for duplicate in existing.iter().skip(1) {
        ulog_warn!(
            "[memory-auto-update] deleting duplicate managed Task {} for agent {}",
            duplicate.id,
            request.agent_id
        );
        stop_managed_task(store, duplicate, "duplicate managed Task cleanup")
            .await
            .map_err(|error| {
                format!(
                    "failed to stop duplicate managed Task {}: {}",
                    duplicate.id, error
                )
            })?;
        crate::task_application::TaskApplication::from_globals()
            .map_err(|error| error.to_string())?
            .delete_internal(&duplicate.id)
            .await
            .map_err(|error| {
                format!(
                    "failed to delete duplicate managed Task {}: {}",
                    duplicate.id, error
                )
            })?;
    }

    if let Some(existing) = keep.as_ref() {
        if normalize_path(&existing.workspace_path) != normalize_path(&request.workspace_path) {
            stop_managed_task(
                store,
                existing,
                "memory auto-update workspace changed; recreating",
            )
            .await?;
            crate::task_application::TaskApplication::from_globals()
                .map_err(|error| error.to_string())?
                .delete_internal(&existing.id)
                .await
                .map_err(|error| {
                    format!(
                        "failed to replace stale-workspace managed Task {}: {}",
                        existing.id, error
                    )
                })?;
            keep = None;
        }
    }

    let Some(mut config) = request
        .memory_auto_update
        .clone()
        .filter(|config| config.enabled)
    else {
        if let Some(task) = keep {
            stop_managed_task(store, &task, "memory auto-update disabled").await?;
            // Disabled and orphaned dispatchers must also release legacy bindings.
            normalize_managed_task_session_shape(store, &task).await?;
            return Ok(ConfigureMemoryAutoUpdateTaskResult {
                enabled: false,
                task_id: Some(task.id),
            });
        }
        return Ok(ConfigureMemoryAutoUpdateTaskResult {
            enabled: false,
            task_id: None,
        });
    };

    apply_heartbeat_timezone_fallback(&mut config, request.heartbeat.as_ref());
    let task = if let Some(existing) = keep {
        reconcile_existing_dispatcher(store, &existing.id, &config).await?
    } else {
        store
            .create_system_managed_direct(crate::task::TaskCreateDirectInput {
                options: Default::default(),
                name: MANAGED_AUTO_UPDATE_NAME.to_string(),
                executor: crate::task::TaskExecutor::Agent,
                description: Some("System-managed memory auto-update dispatcher.".to_string()),
                workspace_id: request.agent_id.clone(),
                workspace_path: request.workspace_path.clone(),
                task_md_content: MANAGED_AUTO_UPDATE_PROMPT.to_string(),
                execution_mode: crate::task::TaskExecutionMode::Recurring,
                run_mode: Some(MANAGED_AUTO_UPDATE_RUN_MODE),
                end_conditions: Some(crate::task::TaskEndConditions::default()),
                interval_minutes: Some(SCAN_CADENCE_MINUTES),
                cron_expression: None,
                cron_timezone: None,
                start_at: Some(next_scan_start_at(&config).to_rfc3339()),
                recurring_window: Some(recurring_window(&config)),
                dispatch_at: None,
                trigger: None,
                model: None,
                provider_id: None,
                permission_mode: None,
                preselected_session_id: None,
                runtime: None,
                runtime_config: None,
                mcp_enabled_servers: None,
                managed_kind: Some(crate::task::MANAGED_KIND_MEMORY_AUTO_UPDATE_BATCH.to_string()),
                source_record_id: None,
                tags: vec!["system".to_string(), "memory".to_string()],
                notification: Some(crate::task::NotificationConfig {
                    desktop: false,
                    bot_channel_id: None,
                    bot_thread: None,
                    events: Some(vec![]),
                    version: None,
                    ..Default::default()
                }),
            })
            .await?
    };

    arm_managed_task(store, task.clone()).await?;
    ulog_info!(
        "[memory-auto-update] armed managed Task {} for agent {} workspace {}",
        task.id,
        request.agent_id,
        request.workspace_path
    );
    Ok(ConfigureMemoryAutoUpdateTaskResult {
        enabled: true,
        task_id: Some(task.id),
    })
}

async fn reconcile_existing_dispatcher(
    store: &std::sync::Arc<crate::task::TaskStore>,
    id: &str,
    config: &MemoryAutoUpdateConfig,
) -> Result<crate::task::Task, String> {
    store
        .reconcile_managed_task(id, |current| dispatcher_update(current, config))
        .await
}

fn dispatcher_update(
    existing: &crate::task::Task,
    config: &MemoryAutoUpdateConfig,
) -> Option<crate::task::TaskUpdateInput> {
    let desired_window = recurring_window(config);
    let start_at = existing
        .managed_start_at_patch(&desired_window, || next_scan_start_at(config).to_rfc3339());
    let drifted = existing.name != MANAGED_AUTO_UPDATE_NAME
        || existing.execution_mode != crate::task::TaskExecutionMode::Recurring
        || existing.interval_minutes != Some(SCAN_CADENCE_MINUTES)
        || existing.cron_expression.is_some()
        || managed_task_session_shape_drifted(existing)
        || start_at.is_some()
        || existing.recurring_window.as_ref() != Some(&desired_window)
        || existing
            .notification
            .as_ref()
            .is_some_and(|value| value.desktop)
        || existing.managed_kind.as_deref()
            != Some(crate::task::MANAGED_KIND_MEMORY_AUTO_UPDATE_BATCH);

    if !drifted {
        return None;
    }

    Some(crate::task::TaskUpdateInput {
        id: existing.id.clone(),
        name: Some(MANAGED_AUTO_UPDATE_NAME.to_string()),
        description: Some("System-managed memory auto-update dispatcher.".to_string()),
        execution_mode: Some(crate::task::TaskExecutionMode::Recurring),
        run_mode: Some(MANAGED_AUTO_UPDATE_RUN_MODE),
        end_conditions: Some(crate::task::TaskEndConditions::default()),
        interval_minutes: Some(SCAN_CADENCE_MINUTES),
        cron_expression: Some(String::new()),
        cron_timezone: Some(String::new()),
        start_at,
        recurring_window: Some(desired_window),
        clear_trigger: true,
        clear_provider_override: true,
        permission_mode: Some(String::new()),
        preselected_session_id: Some(String::new()),
        clear_runtime_override: true,
        clear_mcp_override: true,
        tags: Some(vec!["system".to_string(), "memory".to_string()]),
        notification: Some(crate::task::NotificationConfig {
            desktop: false,
            events: Some(vec![]),
            version: None,
            ..Default::default()
        }),
        prompt: Some(MANAGED_AUTO_UPDATE_PROMPT.to_string()),
        ..Default::default()
    })
}

async fn arm_managed_task(
    store: &std::sync::Arc<crate::task::TaskStore>,
    task: crate::task::Task,
) -> Result<(), String> {
    let scheduler = crate::task_scheduler::get_task_scheduler();
    if let Some(execution) = scheduler.execution_projection(&task.id).await {
        if execution.state == crate::task_scheduler::TaskExecutionState::Running
            && task.status == crate::task::TaskStatus::Running
        {
            return Ok(());
        }
        if execution.state != crate::task_scheduler::TaskExecutionState::Running {
            scheduler.stop(&task.id).await?;
        }
    }
    if task.status == crate::task::TaskStatus::Running {
        return scheduler.start(&task.id).await;
    }
    if scheduler.is_executing(&task.id).await {
        scheduler.stop(&task.id).await?;
    }
    if task.status != crate::task::TaskStatus::Todo {
        store
            .update_status(crate::task::TaskUpdateStatusInput {
                id: task.id.clone(),
                status: crate::task::TaskStatus::Todo,
                message: Some("memory auto-update enabled".to_string()),
                actor: crate::task::TransitionActor::System,
                source: Some(crate::task::TransitionSource::Scheduler),
            })
            .await?;
    }
    crate::task_application::TaskApplication::from_globals()
        .map_err(|error| error.to_string())?
        .run(&task.id)
        .await
        .map_err(|error| error.to_string())
        .map(|_| ())
}

async fn stop_managed_task(
    store: &std::sync::Arc<crate::task::TaskStore>,
    task: &crate::task::Task,
    message: &str,
) -> Result<(), String> {
    if matches!(
        task.status,
        crate::task::TaskStatus::Running | crate::task::TaskStatus::Verifying
    ) {
        store
            .update_status(crate::task::TaskUpdateStatusInput {
                id: task.id.clone(),
                status: crate::task::TaskStatus::Stopped,
                message: Some(message.to_string()),
                actor: crate::task::TransitionActor::System,
                source: Some(crate::task::TransitionSource::Scheduler),
            })
            .await?;
    } else if crate::task_scheduler::get_task_scheduler()
        .is_executing(&task.id)
        .await
    {
        crate::task_scheduler::get_task_scheduler()
            .stop(&task.id)
            .await?;
    }
    Ok(())
}

pub async fn reconcile_memory_auto_update_tasks_from_disk() -> Result<(), String> {
    let agents = load_disk_memory_auto_update_agents()?;
    let mut reconciled_agent_ids = HashSet::new();

    for agent in agents {
        reconciled_agent_ids.insert(agent.request.agent_id.clone());
        if let Err(error) = configure_memory_auto_update_task(agent.request.clone()).await {
            ulog_warn!(
                "[memory-auto-update] startup reconcile failed for agent {} workspace {}: {}",
                agent.request.agent_id,
                agent.request.workspace_path,
                error
            );
        }
    }

    let Some(store) = crate::task::get_task_store() else {
        return Ok(());
    };
    let existing = store
        .list(crate::task::TaskListFilter {
            include_managed: Some(true),
            ..Default::default()
        })
        .await;
    for task in existing {
        if task.managed_kind.as_deref() != Some(crate::task::MANAGED_KIND_MEMORY_AUTO_UPDATE_BATCH)
            || reconciled_agent_ids.contains(&task.workspace_id)
        {
            continue;
        }
        configure_memory_auto_update_task(ConfigureMemoryAutoUpdateTaskRequest {
            agent_id: task.workspace_id.clone(),
            workspace_path: task.workspace_path.clone(),
            memory_auto_update: None,
            heartbeat: None,
        })
        .await?;
    }
    Ok(())
}

fn is_managed_memory_task_for_agent(task: &crate::task::Task, agent_id: &str) -> bool {
    task.managed_kind.as_deref() == Some(crate::task::MANAGED_KIND_MEMORY_AUTO_UPDATE_BATCH)
        && task.workspace_id == agent_id
}

async fn find_managed_tasks_for_agent(agent_id: &str) -> Vec<crate::task::Task> {
    let Some(store) = crate::task::get_task_store() else {
        return Vec::new();
    };
    store
        .list(crate::task::TaskListFilter {
            include_managed: Some(true),
            ..Default::default()
        })
        .await
        .into_iter()
        .filter(|task| is_managed_memory_task_for_agent(task, agent_id))
        .collect()
}

pub(crate) async fn pause_tasks_for_removed_agent(agent_id: &str) -> Result<(), String> {
    let _configure_lifecycle = CONFIGURE_LIFECYCLES.acquire(&[agent_id]).await;
    let store =
        crate::task::get_task_store().ok_or_else(|| "task store not initialized".to_string())?;
    for task in find_managed_tasks_for_agent(agent_id).await {
        stop_managed_task(store, &task, "Agent removed").await?;
    }
    Ok(())
}
pub async fn run_managed_task_batch(
    handle: &AppHandle,
    task: &crate::task::Task,
    queue_id: &str,
) -> Result<ManagedMemoryAutoUpdateOutcome, String> {
    let Some((workspace, config)) =
        load_memory_update_workspace(&task.workspace_id, &task.workspace_path)
    else {
        let text = format!(
            "Memory auto-update hidden batch skipped for agent {}: workspace unavailable or memoryAutoUpdate disabled.",
            task.workspace_id
        );
        return Ok(ManagedMemoryAutoUpdateOutcome {
            success: true,
            scan_error: None,
            termination_unconfirmed: false,
            output_text: text,
        });
    };
    if !is_in_update_window(&config) {
        let text = format!(
            "Memory auto-update hidden batch skipped for {}: outside update window {}-{}.",
            workspace.workspace_path, config.update_window_start, config.update_window_end
        );
        return Ok(ManagedMemoryAutoUpdateOutcome {
            success: true,
            scan_error: None,
            termination_unconfirmed: false,
            output_text: text,
        });
    }

    let sidecar_state = handle
        .try_state::<ManagedSidecarManager>()
        .ok_or_else(|| "SidecarManager state not available".to_string())?;
    let summary = run_batch(
        handle,
        &workspace,
        &config,
        &sidecar_state,
        &task.id,
        queue_id,
    )
    .await;
    Ok(managed_batch_outcome(&summary))
}

fn managed_batch_outcome(summary: &MemoryAutoUpdateBatchSummary) -> ManagedMemoryAutoUpdateOutcome {
    ManagedMemoryAutoUpdateOutcome {
        success: summary.scan_error.is_none() && summary.failed == 0,
        scan_error: summary.scan_error,
        termination_unconfirmed: summary.termination_unconfirmed,
        output_text: format_batch_summary(summary),
    }
}

async fn run_batch<R: Runtime>(
    app_handle: &AppHandle<R>,
    workspace: &MemoryUpdateWorkspace,
    config: &MemoryAutoUpdateConfig,
    sidecar_manager: &ManagedSidecarManager,
    task_id: &str,
    queue_id: &str,
) -> MemoryAutoUpdateBatchSummary {
    let workspace_path = &workspace.workspace_path;
    let mut summary = MemoryAutoUpdateBatchSummary {
        completed_at: Utc::now().to_rfc3339(),
        ..Default::default()
    };

    let Some(inflight) = WorkspaceInflightGuard::acquire(workspace_path).await else {
        summary.skipped_duplicate = 1;
        return summary;
    };

    let scheduler = crate::task_scheduler::get_task_scheduler();
    if !scheduler.authorize_dispatch(task_id, queue_id).await {
        inflight.release().await;
        return summary;
    }

    if let Err(error) = crate::workspace_files::memory_rules::ensure_update_memory_file_for_mode(
        workspace_path,
        workspace.mode,
    ) {
        ulog_warn!(
            "[memory-auto-update] failed to prepare UPDATE_MEMORY.md for {}: {}",
            workspace_path,
            error
        );
        summary.failed = 1;
        inflight.release().await;
        return summary;
    }

    let Some(data_dir) = crate::app_dirs::myagents_data_dir() else {
        summary.scan_error = Some("Session data directory unavailable");
        inflight.release().await;
        return summary;
    };
    let agents = app_handle.try_state::<ManagedAgents>();
    let bots = app_handle.try_state::<ManagedImBots>();
    let candidates = match collect_candidates(
        &data_dir,
        workspace,
        config,
        &mut summary,
        agents.as_deref(),
        bots.as_deref(),
    )
    .await
    {
        Ok(candidates) => candidates,
        Err(error) => {
            summary.scan_error = Some(error);
            inflight.release().await;
            return summary;
        }
    };
    summary.eligible_sessions = candidates.len() as u32;

    let http_client =
        crate::local_http::json_client(Duration::from_secs(MEMORY_UPDATE_HTTP_TIMEOUT_SECS));
    for candidate in candidates {
        // Session deletion takes this same lifecycle before consulting live
        // Task execution ownership. Recheck metadata under the fence, then
        // publish the exact execution binding before releasing it: deletion
        // either wins first (and this stale candidate is skipped) or observes
        // the live batch and cannot remove the Session mid-update.
        let session_lifecycle = crate::sidecar::acquire_session_lifecycle(&[&candidate.id]).await;
        match crate::session_index::one(&data_dir, &candidate.id) {
            Ok(Some(_)) => {}
            Ok(None) => continue,
            Err(_) => {
                summary.scan_error = Some("Cannot read session index");
                break;
            }
        }
        if !scheduler
            .bind_execution_session(task_id, queue_id, &candidate.id)
            .await
        {
            drop(session_lifecycle);
            break;
        }
        drop(session_lifecycle);
        // A router can take the Session lifecycle while holding its own lock.
        // Resolve IM ownership only outside that fence, before waking a Sidecar.
        match candidate
            .still_current(&data_dir, workspace, agents.as_deref(), bots.as_deref())
            .await
        {
            Ok(true) => {}
            Ok(false) => continue,
            Err(error) => {
                summary.scan_error = Some(error);
                break;
            }
        }
        match update_single_session(
            &candidate,
            workspace,
            sidecar_manager,
            app_handle,
            &http_client,
            task_id,
            queue_id,
        )
        .await
        {
            SessionUpdateOutcome::Updated => {
                summary.updated += 1;
                ulog_info!(
                    "[memory-auto-update] session {} updated successfully",
                    candidate.id
                );
            }
            SessionUpdateOutcome::Busy => {
                summary.skipped_busy += 1;
                ulog_info!(
                    "[memory-auto-update] session {} busy; will retry on next scan",
                    candidate.id
                );
            }
            SessionUpdateOutcome::Stale => continue,
            SessionUpdateOutcome::Canceled => break,
            SessionUpdateOutcome::TerminationUnconfirmed(error) => {
                summary.failed += 1;
                summary.termination_unconfirmed = true;
                ulog_warn!(
                    "[memory-auto-update] session {} termination unconfirmed: {}",
                    candidate.id,
                    error
                );
                break;
            }
            SessionUpdateOutcome::Failed(error) => {
                summary.failed += 1;
                ulog_warn!(
                    "[memory-auto-update] session {} update failed: {}",
                    candidate.id,
                    error
                );
            }
        }
    }

    if summary.updated > 0 {
        update_successful_completion(app_handle, &workspace.agent_id, summary.updated).await;
    }

    summary.completed_at = Utc::now().to_rfc3339();
    inflight.release().await;
    summary
}

pub fn format_batch_summary(summary: &MemoryAutoUpdateBatchSummary) -> String {
    let mut text = format!(
        "Memory auto-update batch completed at {}. checked={}, eligible={}, updated={}, skippedRecentInput={}, skippedBusy={}, skippedInactive={}, skippedNoThreshold={}, skippedMinInterval={}, skippedDuplicate={}, failed={}",
        summary.completed_at,
        summary.checked_sessions,
        summary.eligible_sessions,
        summary.updated,
        summary.skipped_recent_input,
        summary.skipped_busy,
        summary.skipped_inactive,
        summary.skipped_no_threshold,
        summary.skipped_min_interval,
        summary.skipped_duplicate,
        summary.failed
    );
    if let Some(error) = summary.scan_error {
        text.push_str(", scanError=");
        text.push_str(error);
    }
    text
}

fn recurring_window(config: &MemoryAutoUpdateConfig) -> crate::cron_task::RecurringWindow {
    crate::cron_task::RecurringWindow {
        timezone: config
            .update_window_timezone
            .clone()
            .unwrap_or_else(|| "Asia/Shanghai".to_string()),
        start: config.update_window_start.clone(),
        end: config.update_window_end.clone(),
    }
}

fn next_scan_start_at(config: &MemoryAutoUpdateConfig) -> DateTime<Utc> {
    let tz_name = config
        .update_window_timezone
        .as_deref()
        .unwrap_or("Asia/Shanghai");
    let Ok(tz) = tz_name.parse::<chrono_tz::Tz>() else {
        return Utc::now() + chrono::Duration::seconds(10);
    };
    let now_local = Utc::now().with_timezone(&tz);
    if is_local_time_in_window(now_local.hour() * 60 + now_local.minute(), config) {
        return Utc::now() + chrono::Duration::seconds(10);
    }

    let start = parse_hhmm(&config.update_window_start).unwrap_or(0);
    let today_start = now_local
        .date_naive()
        .and_hms_opt(start / 60, start % 60, 0)
        .and_then(|naive| naive.and_local_timezone(tz).single())
        .unwrap_or(now_local + chrono::Duration::minutes(1));
    let next = if today_start > now_local {
        today_start
    } else {
        today_start + chrono::Duration::days(1)
    };
    next.with_timezone(&Utc)
}

fn apply_heartbeat_timezone_fallback(
    config: &mut MemoryAutoUpdateConfig,
    heartbeat: Option<&HeartbeatConfig>,
) {
    if config.update_window_timezone.is_none() {
        config.update_window_timezone = heartbeat
            .and_then(|h| h.active_hours.as_ref())
            .map(|hours| hours.timezone.clone());
    }
}

fn memory_update_mode(agent: &AgentConfigRust) -> AgentWorkspaceMode {
    if crate::im::is_agent_workspace_archived(agent) {
        return AgentWorkspaceMode::Standard;
    }
    crate::im::primary_session::effective_mode(&agent.id, agent.enabled)
}

fn load_disk_memory_auto_update_agents() -> Result<Vec<DiskMemoryAutoUpdateAgent>, String> {
    Ok(collect_disk_memory_auto_update_agents(
        crate::im::read_agent_configs_from_disk(),
        memory_update_mode,
    ))
}

fn collect_disk_memory_auto_update_agents(
    agents: Vec<AgentConfigRust>,
    mode_for: impl Fn(&AgentConfigRust) -> AgentWorkspaceMode,
) -> Vec<DiskMemoryAutoUpdateAgent> {
    let mut result = Vec::new();
    for agent in agents {
        let memory_auto_update = agent.memory_auto_update_for(mode_for(&agent));
        if memory_auto_update.is_none() && agent.memory_auto_update.is_none() {
            continue;
        }

        result.push(DiskMemoryAutoUpdateAgent {
            request: ConfigureMemoryAutoUpdateTaskRequest {
                agent_id: agent.id,
                workspace_path: agent.resolved_workspace_path,
                memory_auto_update,
                heartbeat: agent.heartbeat,
            },
        });
    }
    result
}

impl SessionMeta {
    // Select the format before decoding optional fields. One legacy or
    // unreadable entry must not block maintenance of unrelated sessions.
    fn from_index(row: Value) -> Option<Self> {
        if !crate::session_transcript::is_indexed_v2(&row) {
            return None;
        }
        serde_json::from_value(row).ok()
    }

    fn belongs_to(&self, workspace: &MemoryUpdateWorkspace) -> bool {
        if !self
            .agent_dir
            .as_deref()
            .is_some_and(|dir| normalize_path(dir) == normalize_path(&workspace.workspace_path))
            || self
                .other
                .get("origin")
                .and_then(|origin| origin.get("kind"))
                .and_then(Value::as_str)
                == Some("registered-agent")
        {
            return false;
        }
        match self.other.get("projectId") {
            Some(id) => id
                .as_str()
                .is_some_and(|id| Some(id) == workspace.project_id.as_deref()),
            // Only legacy personal Sessions predate Project ownership.
            None => workspace.mode == AgentWorkspaceMode::PersonalProactive,
        }
    }

    /// Reading one's own transcript for maintenance is independent of the
    /// right to expose it to another Session. A mixed peer keeps "deny" but
    /// still needs an unambiguous, current binding to this exact Agent.
    async fn memory_update_owner(
        &self,
        workspace: &MemoryUpdateWorkspace,
        agents: Option<&ManagedAgents>,
        bots: Option<&ManagedImBots>,
    ) -> Option<MemoryUpdateOwner> {
        let history = self.other.get("historyScope").and_then(Value::as_str);
        if workspace.mode == AgentWorkspaceMode::PersonalProactive {
            return (!history.is_some_and(|scope| {
                scope.starts_with("team:") || scope.starts_with("peer:") || scope == "deny"
            }))
            .then_some(MemoryUpdateOwner::Personal);
        }
        if workspace.mode != AgentWorkspaceMode::TeamAi
            || self
                .other
                .get("workerOrigin")
                .is_some_and(|origin| !origin.is_null())
        {
            return None;
        }
        let origin = self.other.get("origin")?.get("kind")?.as_str()?;
        let history = history?;
        if workspace.primary_session_id.as_deref() == Some(&self.id) {
            return (origin == "desktop"
                && history == crate::im::primary_session::team_scope(&workspace.agent_id))
            .then_some(MemoryUpdateOwner::TeamPrimary);
        }
        if origin != "agent-channel" || !(history.starts_with("peer:") || history == "deny") {
            return None;
        }
        let scope = resolve_scope(
            agents,
            bots,
            &self.id,
            Path::new(&workspace.workspace_path),
            ScopeRequest::TurnContext(None),
        )
        .await
        .ok()?;
        let target = scope.binding.as_ref()?;
        if scope.primary_bindings.is_some()
            || target.id.trim().is_empty()
            || scope.session_key.as_deref()?.trim().is_empty()
            || !scope.channels.iter().any(|channel| {
                channel.id == target.channel_id
                    && channel.agent_id.as_deref() == Some(&workspace.agent_id)
            })
        {
            return None;
        }
        let binding = scope.history_binding().ok()??;
        (history == "deny" || history == binding).then_some(MemoryUpdateOwner::TeamPeer(binding))
    }
}

async fn current_memory_update_owner(
    data_dir: &Path,
    agent_id: &str,
    task_path: &str,
    session_id: &str,
    agents: Option<&ManagedAgents>,
    bots: Option<&ManagedImBots>,
) -> Result<Option<(Option<String>, MemoryUpdateOwner)>, &'static str> {
    let Some(row) =
        crate::session_index::one(data_dir, session_id).map_err(|_| "Cannot read session index")?
    else {
        return Ok(None);
    };
    let Some(session) = SessionMeta::from_index(row) else {
        return Ok(None);
    };
    let Some((current, _)) = load_memory_update_workspace(agent_id, task_path) else {
        return Ok(None);
    };
    if session.id != session_id || !session.belongs_to(&current) {
        return Ok(None);
    }
    Ok(session
        .memory_update_owner(&current, agents, bots)
        .await
        .map(|owner| (current.project_id, owner)))
}

impl SessionCandidate {
    async fn still_current(
        &self,
        data_dir: &Path,
        workspace: &MemoryUpdateWorkspace,
        agents: Option<&ManagedAgents>,
        bots: Option<&ManagedImBots>,
    ) -> Result<bool, &'static str> {
        let current = current_memory_update_owner(
            data_dir,
            &workspace.agent_id,
            &workspace.workspace_path,
            &self.id,
            agents,
            bots,
        )
        .await?;
        Ok(current.is_some_and(|(project_id, owner)| {
            project_id == workspace.project_id && owner == self.owner
        }))
    }
}

/// The scheduler independently verifies the active queue and its exact Session.
/// Re-read the Project and current IM route at admission, after Node preparation.
pub(crate) async fn can_dispatch_memory_update(
    task: &crate::task::Task,
    session_id: &str,
    agents: Option<&ManagedAgents>,
    bots: Option<&ManagedImBots>,
) -> bool {
    let Some(data_dir) = crate::app_dirs::myagents_data_dir() else {
        return false;
    };
    task.managed_kind.as_deref() == Some(crate::task::MANAGED_KIND_MEMORY_AUTO_UPDATE_BATCH)
        && matches!(
            current_memory_update_owner(
                &data_dir,
                &task.workspace_id,
                &task.workspace_path,
                session_id,
                agents,
                bots,
            )
            .await,
            Ok(Some(_))
        )
}

// Never include paths, raw row values or serde error text in Task history.
#[cfg(test)]
fn decode_session_index(
    contents: std::io::Result<String>,
) -> Result<Option<Vec<SessionMeta>>, &'static str> {
    use std::io::ErrorKind;
    match contents {
        Ok(text) => serde_json::from_str(strip_bom(&text))
            .map(Some)
            .map_err(|_| "Invalid session index"),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) if error.kind() == ErrorKind::PermissionDenied => {
            Err("Session index permission denied")
        }
        Err(_) => Err("Cannot read session index"),
    }
}

async fn collect_candidates(
    myagents_dir: &Path,
    workspace: &MemoryUpdateWorkspace,
    config: &MemoryAutoUpdateConfig,
    summary: &mut MemoryAutoUpdateBatchSummary,
    agents: Option<&ManagedAgents>,
    bots: Option<&ManagedImBots>,
) -> Result<Vec<SessionCandidate>, &'static str> {
    let sessions = crate::session_index::list(myagents_dir, None, None)
        .map_err(|_| "Cannot read session index")?;

    let now = Utc::now();
    let active_session_cutoff = now - chrono::Duration::days(ACTIVE_SESSION_LOOKBACK_DAYS);
    let idle_cutoff = now - chrono::Duration::minutes(IDLE_COOLDOWN_MINUTES);
    let min_interval_cutoff = now - chrono::Duration::hours(config.interval_hours as i64);
    let mut candidates = Vec::new();

    for session in sessions.into_iter().filter_map(SessionMeta::from_index) {
        if !session.belongs_to(workspace) {
            continue;
        }
        summary.checked_sessions += 1;

        // SQLite session index is only a coarse I/O prefilter. A recent value cannot
        // make a session eligible because automatic turns may have polluted
        // it; eligibility is always decided from the last human JSONL row.
        // Missing/malformed metadata fails open. A recent JSONL mtime also
        // fails open, covering a durable append whose metadata write failed.
        if !crate::session_transcript::is_valid_session_id(&session.id) {
            continue;
        }
        let format = crate::session_transcript::TranscriptFormat::V2;
        let jsonl_path = myagents_dir
            .join("sessions-v2")
            .join(format!("{}.jsonl", session.id));
        let jsonl_modified_at = std::fs::metadata(&jsonl_path)
            .and_then(|m| m.modified())
            .ok()
            .map(DateTime::<Utc>::from);
        if !should_scan_session_history(
            session.last_active_at.as_deref(),
            jsonl_modified_at,
            active_session_cutoff,
        ) {
            summary.skipped_inactive += 1;
            continue;
        }

        // Resolve active chats only after the inexpensive age filter, but
        // before reading any transcript. A worker's scope is not a binding.
        let Some(owner) = session.memory_update_owner(workspace, agents, bots).await else {
            continue;
        };
        let analysis = analyze_session_history(&jsonl_path, &session.id, format);
        if !is_within_active_session_lookback(&analysis, now) {
            summary.skipped_inactive += 1;
            continue;
        }
        if analysis
            .last_memory_update_at
            .is_some_and(|dt| dt > min_interval_cutoff)
        {
            summary.skipped_min_interval += 1;
            continue;
        }
        if analysis.query_count < config.query_threshold {
            summary.skipped_no_threshold += 1;
            continue;
        }

        if analysis
            .last_human_user_at
            .is_some_and(|dt| dt > idle_cutoff)
        {
            summary.skipped_recent_input += 1;
            continue;
        }

        candidates.push(SessionCandidate {
            id: session.id,
            owner,
        });
    }

    Ok(candidates)
}

fn analyze_session_history(
    path: &Path,
    session_id: &str,
    format: crate::session_transcript::TranscriptFormat,
) -> SessionJsonlAnalysis {
    if format == crate::session_transcript::TranscriptFormat::V2 {
        let transcript = match crate::session_transcript::read_file(path, session_id) {
            Ok(transcript) => transcript,
            Err(_) => return SessionJsonlAnalysis::default(),
        };
        let messages: Vec<MessageLine> = transcript
            .projection
            .order
            .iter()
            .filter_map(|id| {
                let message = transcript.projection.messages.get(id)?;
                // Only user rows participate; avoid copying tool bodies to analyze
                // a human-input timestamp or a Memory marker.
                if message["role"] != "user" {
                    return None;
                }
                serde_json::from_value((**message).clone()).ok()
            })
            .collect();
        return analyze_session_messages(&messages);
    }
    let content = match std::fs::read_to_string(path) {
        Ok(content) => content,
        Err(_) => return SessionJsonlAnalysis::default(),
    };
    analyze_session_jsonl_content(&content)
}

fn analyze_session_jsonl_content(content: &str) -> SessionJsonlAnalysis {
    let lines: Vec<MessageLine> = content
        .lines()
        .filter_map(|line| serde_json::from_str::<MessageLine>(line).ok())
        .collect();
    analyze_session_messages(&lines)
}

fn analyze_session_messages(lines: &[MessageLine]) -> SessionJsonlAnalysis {
    let mut last_update_idx: Option<usize> = None;
    let mut last_memory_update_at: Option<DateTime<Utc>> = None;
    let mut last_human_user_at: Option<DateTime<Utc>> = None;

    for (idx, msg) in lines.iter().enumerate() {
        if msg.role.as_deref() != Some("user") {
            continue;
        }
        let text = msg.content.as_ref().map(message_text).unwrap_or_default();
        let ts = message_timestamp(msg);
        if is_memory_update_marker(&text) {
            last_update_idx = Some(idx);
            last_memory_update_at = ts;
            continue;
        }
        if is_human_user_message(msg, &text) {
            if let Some(ts) = ts {
                last_human_user_at = Some(ts);
            }
        }
    }

    let start = last_update_idx.map(|idx| idx + 1).unwrap_or(0);
    let mut query_count = 0u32;
    for msg in lines.iter().skip(start) {
        if msg.role.as_deref() != Some("user") {
            continue;
        }
        let text = msg.content.as_ref().map(message_text).unwrap_or_default();
        if !is_human_user_message(msg, &text) {
            continue;
        }
        query_count += 1;
    }

    SessionJsonlAnalysis {
        query_count,
        last_human_user_at,
        last_memory_update_at,
    }
}

fn is_within_active_session_lookback(analysis: &SessionJsonlAnalysis, now: DateTime<Utc>) -> bool {
    let cutoff = now - chrono::Duration::days(ACTIVE_SESSION_LOOKBACK_DAYS);
    analysis
        .last_human_user_at
        .is_some_and(|timestamp| timestamp >= cutoff)
}

fn should_scan_session_history(
    metadata_last_active_at: Option<&str>,
    jsonl_modified_at: Option<DateTime<Utc>>,
    cutoff: DateTime<Utc>,
) -> bool {
    match metadata_last_active_at.and_then(parse_datetime_utc) {
        None => true,
        Some(timestamp) if timestamp >= cutoff => true,
        Some(_) => jsonl_modified_at.is_some_and(|timestamp| timestamp >= cutoff),
    }
}

async fn update_single_session<R: Runtime>(
    candidate: &SessionCandidate,
    workspace: &MemoryUpdateWorkspace,
    sidecar_manager: &ManagedSidecarManager,
    app_handle: &AppHandle<R>,
    http_client: &reqwest::Client,
    task_id: &str,
    queue_id: &str,
) -> SessionUpdateOutcome {
    let session_id = candidate.id.as_str();
    let owner = SidecarOwner::Task(task_id.to_string());

    let target = {
        let mut mgr = match sidecar_manager.lock() {
            Ok(guard) => guard,
            Err(error) => return SessionUpdateOutcome::Failed(format!("lock: {}", error)),
        };
        if let Some(port) = mgr.get_session_port(session_id) {
            if !mgr.add_session_owner(session_id, owner.clone()) {
                return SessionUpdateOutcome::Failed(
                    "ready Sidecar disappeared before memory-update owner attach".to_string(),
                );
            }
            MemoryUpdateSidecarTarget::Ready(port)
        } else if mgr.generation_for(session_id).is_some() {
            MemoryUpdateSidecarTarget::BoundButNotReady
        } else {
            MemoryUpdateSidecarTarget::Missing
        }
    };

    // Both Ready and Missing paths own the Sidecar before the HTTP request.
    // `ensure_session_sidecar` attaches the supplied owner even if another
    // caller wins creation after the Missing observation.
    let port = match target {
        MemoryUpdateSidecarTarget::Ready(port) => port,
        MemoryUpdateSidecarTarget::BoundButNotReady => return SessionUpdateOutcome::Busy,
        MemoryUpdateSidecarTarget::Missing => {
            let ah = app_handle.clone();
            let sm = sidecar_manager.clone();
            let sid = session_id.to_string();
            let ws = workspace.workspace_path.clone();
            let own = owner.clone();
            let started =
                sidecar::ensure_session_sidecar_with_lifecycle(ah, sm, sid, PathBuf::from(ws), own)
                    .await
                    .map_err(|e| format!("ensure_sidecar: {}", e));

            match started {
                Ok(result) => result.port,
                Err(error) => return SessionUpdateOutcome::Failed(error),
            }
        }
    };

    let mut owner_guard = MemoryUpdateSidecarOwnerGuard {
        manager: sidecar_manager.clone(),
        session_id: session_id.to_string(),
        owner,
        release_on_drop: true,
    };

    if !crate::task_scheduler::get_task_scheduler()
        .authorize_dispatch(task_id, queue_id)
        .await
    {
        return SessionUpdateOutcome::Canceled;
    }

    // Starting a cold Sidecar can outlive a channel rotation or mode change.
    let Some(data_dir) = crate::app_dirs::myagents_data_dir() else {
        return SessionUpdateOutcome::Failed("Session data directory unavailable".into());
    };
    let agents = app_handle.try_state::<ManagedAgents>();
    let bots = app_handle.try_state::<ManagedImBots>();
    match candidate
        .still_current(&data_dir, workspace, agents.as_deref(), bots.as_deref())
        .await
    {
        Ok(true) => {}
        Ok(false) => return SessionUpdateOutcome::Stale,
        Err(error) => return SessionUpdateOutcome::Failed(error.into()),
    }

    // From this point the HTTP request may reach the runtime even if this
    // worker is canceled or panics. Keep the Task owner by default; only a
    // concrete response that proves the turn settled may release it.
    owner_guard.retain_for_task_stop();
    let outcome = post_memory_update(http_client, port, session_id, task_id, queue_id).await;
    if !matches!(outcome, SessionUpdateOutcome::TerminationUnconfirmed(_)) {
        owner_guard.confirm_turn_settled();
    }
    outcome
}

async fn post_memory_update(
    http_client: &reqwest::Client,
    port: u16,
    session_id: &str,
    task_id: &str,
    queue_id: &str,
) -> SessionUpdateOutcome {
    let url = format!("http://127.0.0.1:{}/api/memory/update", port);
    let response = match http_client
        .post(&url)
        .json(&serde_json::json!({
            "source": "auto",
            "sessionId": session_id,
            "taskId": task_id,
            "queueId": queue_id,
        }))
        .send()
        .await
    {
        Ok(response) => response,
        Err(error) => {
            return SessionUpdateOutcome::TerminationUnconfirmed(format!(
                "HTTP request failed after dispatch: {}",
                error
            ));
        }
    };
    let status = response.status();
    let parsed = response.json::<MemoryUpdateResponse>().await;
    let body = match parsed {
        Ok(body) => body,
        Err(error) => {
            return SessionUpdateOutcome::TerminationUnconfirmed(format!(
                "Failed to read memory update response after dispatch (status {}): {}",
                status, error
            ));
        }
    };
    if body.termination_unconfirmed {
        return SessionUpdateOutcome::TerminationUnconfirmed(
            body.reason
                .unwrap_or_else(|| "runtime turn may still be alive".to_string()),
        );
    }
    match body.status.as_str() {
        "completed" => SessionUpdateOutcome::Updated,
        "skipped" if body.reason.as_deref() == Some("session_busy") => SessionUpdateOutcome::Busy,
        "timeout" => SessionUpdateOutcome::Failed("turn timed out".to_string()),
        "skipped" => SessionUpdateOutcome::Failed(format!("skipped: {:?}", body.reason)),
        "error" => SessionUpdateOutcome::Failed(format!("turn failed: {:?}", body.reason)),
        other => SessionUpdateOutcome::Failed(format!("unexpected status: {}", other)),
    }
}

async fn update_successful_completion<R: Runtime>(
    app_handle: &AppHandle<R>,
    agent_id: &str,
    updated_count: u32,
) {
    let agent_id = agent_id.to_string();
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let config_path = crate::app_dirs::myagents_data_dir()
            .ok_or("No data dir")?
            .join("config.json");
        with_config_lock(&config_path, true, |config| {
            let Some(agents) = config.get_mut("agents").and_then(|v| v.as_array_mut()) else {
                return Ok(());
            };
            let Some(agent) = agents
                .iter_mut()
                .find(|agent| agent.get("id").and_then(Value::as_str) == Some(agent_id.as_str()))
            else {
                return Ok(());
            };
            let current = agent
                .get("memoryAutoUpdate")
                .cloned()
                .unwrap_or_else(|| serde_json::json!({}));
            let mut mau: MemoryAutoUpdateConfig =
                serde_json::from_value(current).unwrap_or_default();
            mau.last_batch_at = Some(Utc::now().to_rfc3339());
            mau.last_batch_session_count = Some(updated_count);
            agent["memoryAutoUpdate"] = serde_json::to_value(mau).unwrap_or(Value::Null);
            Ok(())
        })?;
        Ok(())
    })
    .await;

    match result {
        Ok(Ok(())) => {
            let _ = app_handle.emit("agent:config-changed", serde_json::json!({}));
        }
        Ok(Err(error)) => ulog_warn!("[memory-auto-update] failed to update config: {}", error),
        Err(error) => ulog_warn!(
            "[memory-auto-update] config update spawn_blocking failed: {}",
            error
        ),
    }
}

fn enabled_memory_auto_update_agent_by_id(
    agent_id: &str,
    agents: Vec<AgentConfigRust>,
    mode_for: impl Fn(&AgentConfigRust) -> AgentWorkspaceMode,
) -> Option<(AgentConfigRust, MemoryAutoUpdateConfig, AgentWorkspaceMode)> {
    let mut matches = agents.into_iter().filter(|agent| agent.id == agent_id);
    let agent = matches.next()?;
    let mode = mode_for(&agent);
    if matches.next().is_some() || !agent.primary_matches(mode) {
        return None;
    }
    let mut config = agent
        .memory_auto_update_for(mode)
        .filter(|config| config.enabled)?;
    apply_heartbeat_timezone_fallback(&mut config, agent.heartbeat.as_ref());
    Some((agent, config, mode))
}

fn load_memory_update_workspace(
    agent_id: &str,
    task_path: &str,
) -> Option<(MemoryUpdateWorkspace, MemoryAutoUpdateConfig)> {
    let (agent, config, mode) = enabled_memory_auto_update_agent_by_id(
        agent_id,
        crate::im::read_agent_configs_from_disk(),
        memory_update_mode,
    )?;
    let workspace_path = agent.resolved_workspace_path;
    if normalize_path(&workspace_path) != normalize_path(task_path) {
        return None;
    }
    let project_id = crate::im::project_id_for_agent(agent_id);
    if mode == AgentWorkspaceMode::TeamAi {
        let current =
            crate::session_metadata::current_project_workspace(project_id.as_deref()?).ok()??;
        if normalize_path(&workspace_path) != normalize_path(&current.agent_dir) {
            return None;
        }
    }
    Some((
        MemoryUpdateWorkspace {
            agent_id: agent.id,
            workspace_path,
            project_id,
            mode,
            primary_session_id: agent.primary_session_id,
        },
        config,
    ))
}

pub fn is_in_update_window(config: &MemoryAutoUpdateConfig) -> bool {
    let tz_name = config
        .update_window_timezone
        .as_deref()
        .unwrap_or("Asia/Shanghai");
    let tz: chrono_tz::Tz = match tz_name.parse() {
        Ok(tz) => tz,
        Err(_) => {
            ulog_warn!(
                "[memory-auto-update] invalid timezone '{}', assuming in-window",
                tz_name
            );
            return true;
        }
    };

    let now = Utc::now().with_timezone(&tz);
    is_local_time_in_window(now.hour() * 60 + now.minute(), config)
}

fn is_local_time_in_window(now_minutes: u32, config: &MemoryAutoUpdateConfig) -> bool {
    let start = parse_hhmm(&config.update_window_start).unwrap_or(0);
    let end = parse_hhmm(&config.update_window_end).unwrap_or(360);
    if start <= end {
        now_minutes >= start && now_minutes < end
    } else {
        now_minutes >= start || now_minutes < end
    }
}

fn parse_hhmm(s: &str) -> Option<u32> {
    let (h, m) = s.split_once(':')?;
    let h: u32 = h.parse().ok()?;
    let m: u32 = m.parse().ok()?;
    if h > 23 || m > 59 {
        return None;
    }
    Some(h * 60 + m)
}

fn message_timestamp(message: &MessageLine) -> Option<DateTime<Utc>> {
    message
        .timestamp
        .as_deref()
        .or(message.created_at.as_deref())
        .and_then(parse_datetime_utc)
}

fn parse_datetime_utc(raw: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(raw)
        .map(|dt| dt.with_timezone(&Utc))
        .ok()
}

fn message_text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .map(message_text)
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Object(obj) => obj
            .get("text")
            .or_else(|| obj.get("content"))
            .map(message_text)
            .unwrap_or_default(),
        _ => String::new(),
    }
}

fn is_memory_update_marker(text: &str) -> bool {
    let trimmed = text.trim_start();
    leading_system_reminder_kind(text) == Some("MEMORY_UPDATE")
        || trimmed.starts_with("<MEMORY_UPDATE>")
        || trimmed.starts_with("/UPDATE_MEMORY")
}

fn is_automatic_user_text(text: &str) -> bool {
    let leading_kind = leading_system_reminder_kind(text);
    is_memory_update_marker(text)
        || matches!(
            leading_kind,
            Some(
                "HEARTBEAT"
                    | "CRON_TASK"
                    | "LOCAL_COMMAND_OUTPUT"
                    | "myagents-session-event"
                    | "myagents-space-issue"
            )
        )
}

fn human_user_text(text: &str) -> Option<String> {
    if is_automatic_user_text(text) {
        return None;
    }

    let visible = strip_leading_system_reminder(text);
    (!visible.trim().is_empty()).then_some(visible)
}

fn is_human_user_message(message: &MessageLine, text: &str) -> bool {
    if is_automatic_user_text(text) {
        return false;
    }
    human_user_text(text).is_some()
        || message
            .attachments
            .as_ref()
            .is_some_and(|attachments| match attachments {
                Value::Array(items) => !items.is_empty(),
                Value::Null => false,
                _ => true,
            })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn non_team_mode(agent: &AgentConfigRust) -> AgentWorkspaceMode {
        crate::im::types::resolve_agent_workspace_mode(None, agent.enabled)
    }

    fn runtime_agent(
        id: &str,
        workspace: &str,
        memory_auto_update: Option<MemoryAutoUpdateConfig>,
    ) -> crate::im::types::AgentConfigRust {
        let mut agent = serde_json::from_value::<crate::im::types::AgentConfigRust>(
            serde_json::json!({ "id": id, "name": "Agent", "enabled": true }),
        )
        .expect("valid runtime Agent fixture");
        agent.resolved_workspace_path = workspace.to_string();
        agent.memory_auto_update = memory_auto_update;
        agent
    }

    fn paused_runtime_agent(
        id: &str,
        workspace: &str,
        memory_auto_update: Option<MemoryAutoUpdateConfig>,
    ) -> crate::im::types::AgentConfigRust {
        let mut agent = runtime_agent(id, workspace, memory_auto_update);
        agent.enabled = false;
        agent
    }

    fn managed_memory_task(agent_id: &str, workspace: &str) -> crate::task::Task {
        serde_json::from_value(serde_json::json!({
            "id": format!("task-{agent_id}"),
            "name": MANAGED_AUTO_UPDATE_NAME,
            "executor": "agent",
            "workspaceId": agent_id,
            "workspacePath": workspace,
            "executionMode": "recurring",
            "runMode": "new-session",
            "sessionIds": [],
            "status": "running",
            "tags": ["system", "memory"],
            "createdAt": 1,
            "updatedAt": 1,
            "statusHistory": [],
            "dispatchOrigin": "direct",
            "managedKind": crate::task::MANAGED_KIND_MEMORY_AUTO_UPDATE_BATCH
        }))
        .expect("valid managed Memory Task fixture")
    }

    #[test]
    fn managed_batch_dispatcher_has_no_persistent_session_binding() {
        let current = managed_memory_task("agent-current", "/repo/current");
        assert_eq!(
            MANAGED_AUTO_UPDATE_RUN_MODE,
            crate::task::TaskRunMode::NewSession
        );
        assert!(!managed_task_session_shape_drifted(&current));
        assert!(current.preselected_session_id.is_none());
        assert!(!crate::task_execution::uses_session_engine(&current));

        let mut legacy = current;
        legacy.run_mode = Some(crate::task::TaskRunMode::SingleSession);
        assert!(managed_task_session_shape_drifted(&legacy));

        legacy.preselected_session_id = Some("legacy-session".to_string());
        assert!(managed_task_session_shape_drifted(&legacy));
    }

    #[tokio::test]
    async fn managed_reconcile_refreshes_dispatcher_window_without_stopping() {
        crate::task::ensure_test_docs_root();
        for fired in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let mut row = managed_memory_task("agent", "/repo");
            row.id = uuid::Uuid::new_v4().to_string();
            row.interval_minutes = Some(SCAN_CADENCE_MINUTES);
            row.run_mode = Some(crate::task::TaskRunMode::SingleSession);
            row.preselected_session_id = Some("legacy".into());
            row.start_at = (!fired).then(|| "2099-01-01T00:00:00Z".to_owned());
            // Older rows only have lastExecutedAt. Use the recovered anchor under the control lock.
            row.last_executed_at = fired.then(|| Utc::now().timestamp_millis() - 60_000);
            let mut config = base_config();
            row.recurring_window = Some(recurring_window(&config));
            config.update_window_start = "01:00".to_owned();
            std::fs::write(
                dir.path().join("tasks.jsonl"),
                serde_json::to_string(&row).unwrap(),
            )
            .unwrap();
            let store = std::sync::Arc::new(crate::task::TaskStore::new(dir.path().to_owned()));
            let result = reconcile_existing_dispatcher(&store, &row.id, &config).await;
            let persisted = crate::task::TaskStore::new(dir.path().to_owned())
                .get(&row.id)
                .await
                .unwrap();
            assert_eq!(persisted.status, crate::task::TaskStatus::Running);
            assert!(persisted.status_history.is_empty());
            let saved = result.unwrap();
            assert!(!managed_task_session_shape_drifted(&persisted));
            assert_eq!(persisted.recurring_window, Some(recurring_window(&config)));
            assert_eq!(persisted.last_scheduled_at, row.last_executed_at);
            if fired {
                assert!(persisted.start_at.is_none());
            } else {
                assert_ne!(persisted.start_at, row.start_at);
                assert!(DateTime::parse_from_rfc3339(persisted.start_at.as_ref().unwrap()).is_ok());
            }
            assert!(dispatcher_update(&saved, &config).is_none());
        }
    }

    #[tokio::test]
    async fn managed_reconcile_preserves_live_execution_and_rolls_back_failed_write() {
        crate::task::ensure_test_docs_root();
        let dir = tempfile::tempdir().unwrap();
        let mut row = managed_memory_task("agent", "/repo");
        row.id = uuid::Uuid::new_v4().to_string();
        row.interval_minutes = Some(SCAN_CADENCE_MINUTES);
        row.start_at = Some("2099-01-01T00:00:00Z".into());
        let config = base_config();
        row.recurring_window = Some(recurring_window(&config));
        row.run_mode = Some(crate::task::TaskRunMode::SingleSession);
        let path = crate::task::task_docs_dir(&row.id).unwrap().join("task.md");
        crate::task::write_atomic_text(&path, "previous instructions").unwrap();
        let original = serde_json::to_string(&row).unwrap();
        let index = dir.path().join("tasks.jsonl");
        std::fs::write(&index, &original).unwrap();
        let store = std::sync::Arc::new(crate::task::TaskStore::new(dir.path().to_owned()));
        let scheduler = crate::task_scheduler::get_task_scheduler();
        let queue = scheduler.claim_execution_for_test(&row.id).await.unwrap();
        let busy = reconcile_existing_dispatcher(&store, &row.id, &config).await;
        assert!(busy.is_err());
        assert!(scheduler.is_executing(&row.id).await);
        scheduler.release_execution_for_test(&row.id, &queue).await;

        // Fail the row write after task.md was staged. Both must stay unchanged.
        let obstacle = dir.path().join("tasks.jsonl.tmp");
        std::fs::create_dir(&obstacle).unwrap();
        let error = reconcile_existing_dispatcher(&store, &row.id, &config)
            .await
            .unwrap_err();
        assert!(error.contains("open tasks tmp"), "{error}");
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "previous instructions"
        );
        assert_eq!(std::fs::read_to_string(&index).unwrap(), original);
        assert_eq!(
            serde_json::to_string(&store.get(&row.id).await.unwrap()).unwrap(),
            original
        );
        std::fs::remove_dir(obstacle).unwrap();
        let saved = reconcile_existing_dispatcher(&store, &row.id, &config)
            .await
            .unwrap();
        assert_eq!(saved.start_at, row.start_at);
        assert_eq!(saved.status, crate::task::TaskStatus::Running);
        assert!(!managed_task_session_shape_drifted(&saved));
    }

    #[tokio::test]
    async fn inactive_reconcile_normalizes_historical_dispatcher_rows_in_place() {
        for (suffix, binding) in [("unbound", None), ("bound", Some("legacy-session"))] {
            let dir = tempfile::tempdir().expect("tempdir");
            let data_dir = dir.path().join(suffix);
            std::fs::create_dir_all(&data_dir).expect("create Task data dir");

            let mut legacy = managed_memory_task("agent-legacy", "/repo/legacy");
            legacy.status = crate::task::TaskStatus::Stopped;
            legacy.run_mode = Some(crate::task::TaskRunMode::SingleSession);
            legacy.preselected_session_id = binding.map(str::to_string);
            let serialized = format!(
                "{}\n",
                serde_json::to_string(&legacy).expect("serialize legacy Task")
            );
            std::fs::write(data_dir.join("tasks.jsonl"), serialized)
                .expect("seed legacy Task store");

            let store = std::sync::Arc::new(crate::task::TaskStore::new(data_dir.clone()));
            let loaded = store.get(&legacy.id).await.expect("load legacy Task");
            let normalized = normalize_managed_task_session_shape(&store, &loaded)
                .await
                .expect("normalize inactive historical dispatcher");

            assert_eq!(normalized.id, legacy.id);
            assert_eq!(
                normalized.run_mode,
                Some(crate::task::TaskRunMode::NewSession)
            );
            assert!(normalized.preselected_session_id.is_none());

            drop(store);
            let persisted = crate::task::TaskStore::new(data_dir)
                .get(&legacy.id)
                .await
                .expect("reload normalized Task");
            assert_eq!(
                persisted.run_mode,
                Some(crate::task::TaskRunMode::NewSession)
            );
            assert!(persisted.preselected_session_id.is_none());
        }
    }
    use crate::workspace_files::memory_rules::ensure_update_memory_file_at as ensure_update_memory_file;

    fn spawn_owner_guard_test_child() -> crate::process_cmd::ChildTree {
        #[cfg(windows)]
        let mut command = {
            let mut command = crate::process_cmd::new("powershell");
            command.args(["-NoProfile", "-Command", "Start-Sleep -Seconds 60"]);
            command
        };
        #[cfg(not(windows))]
        let mut command = {
            let mut command = crate::process_cmd::new("sleep");
            command.arg("60");
            command
        };
        command
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        crate::process_cmd::spawn_tree(&mut command).expect("spawn owner guard test child")
    }

    async fn wait_until_session_owner_released(
        manager: &crate::sidecar::ManagedSidecarManager,
        session_id: &str,
    ) {
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                if !manager
                    .lock()
                    .expect("sidecar manager lock")
                    .session_has_owners(session_id)
                {
                    return;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("deferred Drop owner release completes");
    }

    fn base_config() -> MemoryAutoUpdateConfig {
        MemoryAutoUpdateConfig {
            enabled: true,
            interval_hours: 24,
            query_threshold: 2,
            update_window_start: "00:00".to_string(),
            update_window_end: "07:00".to_string(),
            update_window_timezone: Some("Asia/Shanghai".to_string()),
            last_batch_at: None,
            last_batch_session_count: None,
        }
    }

    #[test]
    fn memory_update_response_decodes_termination_ambiguity_from_node_wire_shape() {
        let response: MemoryUpdateResponse = serde_json::from_value(serde_json::json!({
            "status": "timeout",
            "terminationUnconfirmed": true
        }))
        .expect("decode memory update response");

        assert!(response.termination_unconfirmed);
    }

    #[test]
    fn batch_scan_reports_permission_denied_without_private_details() {
        let error = std::io::Error::new(std::io::ErrorKind::PermissionDenied, "/private/path");
        let scan_error = decode_session_index(Err(error)).unwrap_err();
        let outcome = managed_batch_outcome(&MemoryAutoUpdateBatchSummary {
            scan_error: Some(scan_error),
            ..Default::default()
        });
        assert!(!outcome.success);
        assert_eq!(outcome.scan_error, Some("Session index permission denied"));
        assert!(!outcome.output_text.contains("/private/path"));
    }

    #[cfg(unix)]
    #[test]
    fn batch_scan_distinguishes_failure_from_no_candidates() {
        // macOS places temp_dir under /private/var, which cannot host a workspace.
        let home = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).unwrap();
        let output = crate::process_cmd::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "memory_auto_update::tests::batch_scan_child",
                "--nocapture",
            ])
            .env("HOME", home.path())
            .env("MYAGENTS_SCAN_TEST_HOME", home.path())
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn batch_scan_child() {
        let Some(home) = std::env::var_os("MYAGENTS_SCAN_TEST_HOME") else {
            return;
        };
        let dir = PathBuf::from(home);
        assert_eq!(dirs::home_dir().unwrap(), dir);
        let index = dir.join(".myagents/sessions.sqlite/identity");
        let workspace = dir.join("workspace");
        std::fs::create_dir_all(dir.join(".myagents")).unwrap();
        std::fs::create_dir(&workspace).unwrap();
        let app = tauri::test::mock_app();
        let manager = ManagedSidecarManager::default();
        let scheduler = crate::task_scheduler::get_task_scheduler();
        let task = "scan-test";
        let queue = scheduler.claim_execution_for_test(task).await.unwrap();
        let config = base_config();
        let target = MemoryUpdateWorkspace {
            agent_id: "a".into(),
            workspace_path: workspace.to_str().unwrap().to_owned(),
            project_id: None,
            mode: AgentWorkspaceMode::PersonalProactive,
            primary_session_id: None,
        };
        let run = || run_batch(app.handle(), &target, &config, &manager, task, &queue);
        let root = dir.join(".myagents");
        let mut identity = Vec::new();
        for (stage, error) in [
            (0, Some("Cannot read session index")),
            (1, None),
            (2, Some("Cannot read session index")),
            (3, None),
        ] {
            match stage {
                1 => {
                    crate::session_index::seed(&root, &serde_json::json!([]));
                    identity = std::fs::read(&index).unwrap();
                }
                2 => std::fs::write(&index, "private-id").unwrap(),
                3 => std::fs::write(&index, &identity).unwrap(),
                _ => {}
            }
            let summary = run().await;
            assert!(workspace.join("UPDATE_MEMORY.md").is_file());
            assert_eq!(summary.skipped_duplicate, 0);
            assert_eq!(summary.failed, 0);
            assert_eq!(summary.eligible_sessions, 0);
            let outcome = managed_batch_outcome(&summary);
            assert_eq!(outcome.success, error.is_none());
            assert_eq!(outcome.scan_error, error);
            let output = outcome.output_text;
            assert_eq!(output.contains("scanError="), error.is_some(), "{output}");
            assert!(!output.contains("private-id") && !output.contains(dir.to_str().unwrap()));
        }

        // Hold the deletion fence. The first poll scans a real eligible Session
        // and blocks at the fence before the second branch replaces the index.
        let history = dir.join(".myagents/sessions-v2");
        std::fs::create_dir(&history).unwrap();
        let messages = (0..2).map(|i| format!("{}\n", serde_json::json!({"id":i.to_string(),"role":"user","content":"question","timestamp":Utc::now() - chrono::Duration::hours(1)}))).collect::<String>();
        crate::session_transcript::v2_fixture::write(history.join("candidate.jsonl"), &messages)
            .unwrap();
        let rows =
            serde_json::json!([{"id":"candidate", "agentDir": workspace, "transcriptFormat":2}]);
        // An equally active V1 must not be inspected or scheduled.
        std::fs::create_dir_all(root.join("sessions")).unwrap();
        std::fs::write(root.join("sessions/candidate.jsonl"), &messages).unwrap();
        crate::session_index::seed(
            &root,
            &serde_json::json!([{"id":"candidate","agentDir":workspace}]),
        );
        assert_eq!(run().await.eligible_sessions, 0);
        for (replacement, expected_success) in [("[", false), ("[]", true)] {
            std::fs::write(&index, &identity).unwrap();
            crate::session_index::seed(&root, &rows);
            let guard = crate::sidecar::acquire_session_lifecycle(&["candidate"]).await;
            let (summary, ()) = tokio::join!(biased; run(), async {
                if expected_success {crate::session_index::seed(&root,&serde_json::json!([]));} else {std::fs::write(&index, replacement).unwrap();}
                drop(guard);
            });
            assert_eq!(summary.eligible_sessions, 1);
            assert_eq!(summary.failed, 0);
            assert_eq!(managed_batch_outcome(&summary).success, expected_success);
        }
        scheduler.release_execution_for_test(task, &queue).await;
    }

    #[test]
    fn v2_history_uses_valid_product_prefix_for_human_input_analysis() {
        let fixtures: Value = serde_json::from_str(include_str!(
            "../../src/shared/fixtures/session-transcript-v2.json"
        ))
        .unwrap();
        let fixture = fixtures["cases"]
            .as_array()
            .unwrap()
            .iter()
            .find(|f| f["name"] == "steer-late-tool-confirm-retract-usage")
            .unwrap();
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("fixture-session.jsonl");
        std::fs::write(
            &path,
            format!("{}{{\"batch\":", fixture["wire"].as_str().unwrap()),
        )
        .unwrap();
        let analysis = analyze_session_history(
            &path,
            "fixture-session",
            crate::session_transcript::TranscriptFormat::V2,
        );
        assert_eq!(analysis.query_count, 2);
        assert_eq!(
            analysis.last_human_user_at.unwrap().to_rfc3339(),
            "2026-09-12T00:00:00+00:00"
        );
        assert!(analysis.last_memory_update_at.is_none());
        // The decoder cannot turn an invalid V2 header into legacy rows.
        std::fs::write(
            &path,
            "{\"role\":\"user\",\"content\":\"not a V2 transcript\"}\n",
        )
        .unwrap();
        assert_eq!(
            analyze_session_history(
                &path,
                "fixture-session",
                crate::session_transcript::TranscriptFormat::V2
            )
            .query_count,
            0
        );
    }

    #[test]
    fn jsonl_analysis_resets_queries_when_memory_update_is_dispatched() {
        let content = r#"{"role":"user","content":"before","timestamp":"2026-01-01T00:00:00.000Z"}
{"role":"user","content":"<system-reminder><MEMORY_UPDATE>update</MEMORY_UPDATE></system-reminder>","timestamp":"2026-01-01T01:00:00.000Z"}
{"role":"assistant","content":"provider failed","timestamp":"2026-01-01T01:01:00.000Z"}
{"role":"user","content":"q1","timestamp":"2026-01-01T02:00:00.000Z"}
{"role":"user","content":"<system-reminder><HEARTBEAT>hidden</HEARTBEAT></system-reminder>","timestamp":"2026-01-01T02:05:00.000Z"}
{"role":"user","content":[{"type":"text","text":"q2"}],"timestamp":"2026-01-01T03:00:00.000Z"}"#;

        let analysis = analyze_session_jsonl_content(content);

        assert_eq!(analysis.query_count, 2);
        assert_eq!(
            analysis
                .last_memory_update_at
                .expect("memory marker")
                .to_rfc3339(),
            "2026-01-01T01:00:00+00:00"
        );
        assert_eq!(
            analysis.last_human_user_at.expect("last user").to_rfc3339(),
            "2026-01-01T03:00:00+00:00"
        );
    }

    #[test]
    fn latest_memory_dispatch_throttles_even_when_the_turn_fails() {
        let content = r#"{"role":"user","content":"<system-reminder><MEMORY_UPDATE>first</MEMORY_UPDATE></system-reminder>","timestamp":"2026-01-01T01:00:00.000Z"}
{"role":"assistant","content":"MEMORY_UPDATE_OK","timestamp":"2026-01-01T01:01:00.000Z"}
{"role":"user","content":"q1","timestamp":"2026-01-01T02:00:00.000Z"}
{"role":"user","content":"<system-reminder><MEMORY_UPDATE>retry</MEMORY_UPDATE></system-reminder>","timestamp":"2026-01-01T03:00:00.000Z"}
{"role":"assistant","content":"provider failed","timestamp":"2026-01-01T03:01:00.000Z"}
{"role":"user","content":"q2","timestamp":"2026-01-01T04:00:00.000Z"}"#;

        let analysis = analyze_session_jsonl_content(content);

        assert_eq!(analysis.query_count, 1);
        assert_eq!(
            analysis
                .last_memory_update_at
                .expect("last dispatched memory update")
                .to_rfc3339(),
            "2026-01-01T03:00:00+00:00"
        );
    }

    #[test]
    fn dispatched_memory_marker_creates_cooldown_without_an_assistant_reply() {
        let content = r#"{"role":"user","content":"q1","timestamp":"2026-01-01T01:00:00.000Z"}
{"role":"user","content":"<system-reminder><MEMORY_UPDATE>orphan</MEMORY_UPDATE></system-reminder>","timestamp":"2026-01-01T02:00:00.000Z"}
{"role":"user","content":"q2","timestamp":"2026-01-01T03:00:00.000Z"}"#;

        let analysis = analyze_session_jsonl_content(content);

        assert_eq!(analysis.query_count, 1);
        assert_eq!(
            analysis
                .last_memory_update_at
                .expect("memory dispatch marker")
                .to_rfc3339(),
            "2026-01-01T02:00:00+00:00"
        );
    }

    #[test]
    fn jsonl_analysis_uses_visible_goal_queries_but_ignores_automatic_turns() {
        let content = r#"{"role":"user","content":"<system-reminder><GOAL_CONTINUATION>hidden</GOAL_CONTINUATION></system-reminder>first goal query","timestamp":"2026-01-01T01:00:00.000Z"}
{"role":"user","content":"<system-reminder><GOAL_CONTINUATION>hidden</GOAL_CONTINUATION></system-reminder>","timestamp":"2026-01-01T02:00:00.000Z"}
{"role":"user","content":"<system-reminder><CRON_TASK>hidden</CRON_TASK></system-reminder>scheduled prompt","timestamp":"2026-01-01T03:00:00.000Z"}
{"role":"user","content":"<system-reminder><GOAL_CONTEXT>hidden</GOAL_CONTEXT></system-reminder>follow-up","timestamp":"2026-01-01T04:00:00.000Z"}"#;

        let analysis = analyze_session_jsonl_content(content);

        assert_eq!(analysis.query_count, 2);
        assert_eq!(
            analysis
                .last_human_user_at
                .expect("visible goal query")
                .to_rfc3339(),
            "2026-01-01T04:00:00+00:00"
        );
    }

    #[test]
    fn jsonl_analysis_counts_attachment_only_human_input() {
        let content = r#"{"role":"user","content":"<system-reminder><MEMORY_UPDATE>maintain</MEMORY_UPDATE></system-reminder>","timestamp":"2026-01-01T00:00:00.000Z"}
{"role":"user","content":"","attachments":[{"path":"image.png"}],"timestamp":"2026-01-01T01:00:00.000Z"}
{"role":"user","content":"<system-reminder><CRON_TASK>scheduled</CRON_TASK></system-reminder>","attachments":[{"path":"maintenance.txt"}],"timestamp":"2026-01-01T02:00:00.000Z"}"#;

        let analysis = analyze_session_jsonl_content(content);

        assert_eq!(analysis.query_count, 1);
        assert_eq!(
            analysis
                .last_human_user_at
                .expect("attachment-only human input")
                .to_rfc3339(),
            "2026-01-01T01:00:00+00:00"
        );
    }

    #[test]
    fn marker_detection_uses_the_standard_leading_reminder_protocol() {
        assert!(is_memory_update_marker(
            "<system-reminder><MEMORY_UPDATE>maintain</MEMORY_UPDATE></system-reminder>"
        ));
        assert!(is_memory_update_marker("  /UPDATE_MEMORY maintain"));
        assert!(is_memory_update_marker(
            "<MEMORY_UPDATE>legacy</MEMORY_UPDATE>"
        ));
        assert!(!is_memory_update_marker(
            "请解释为什么日志里出现 /UPDATE_MEMORY"
        ));
        assert!(human_user_text("请解释 <CRON_TASK> 标签").is_some());
        assert!(is_automatic_user_text(
            "<system-reminder><LOCAL_COMMAND_OUTPUT>local</LOCAL_COMMAND_OUTPUT></system-reminder><local-command-stdout>cost output</local-command-stdout>"
        ));
        assert!(is_automatic_user_text(
            "<system-reminder><myagents-session-event type=\"watch.completed\">result</myagents-session-event></system-reminder>"
        ));
        assert!(is_automatic_user_text(
            "<system-reminder><myagents-space-issue>issue</myagents-space-issue></system-reminder>"
        ));
        assert!(human_user_text("请解释 <inbox-message> 标签").is_some());
    }

    #[test]
    fn active_session_lookback_requires_human_input_within_seven_days() {
        let now = parse_datetime_utc("2026-01-08T12:00:00.000Z").unwrap();
        let exactly_seven_days = SessionJsonlAnalysis {
            last_human_user_at: parse_datetime_utc("2026-01-01T12:00:00.000Z"),
            ..Default::default()
        };
        let too_old = SessionJsonlAnalysis {
            last_human_user_at: parse_datetime_utc("2026-01-01T11:59:59.999Z"),
            ..Default::default()
        };

        assert!(is_within_active_session_lookback(&exactly_seven_days, now));
        assert!(!is_within_active_session_lookback(&too_old, now));
        assert!(!is_within_active_session_lookback(
            &SessionJsonlAnalysis::default(),
            now,
        ));
    }

    #[test]
    fn metadata_is_only_a_coarse_prefilter_and_jsonl_remains_authority() {
        let now = parse_datetime_utc("2026-01-08T12:00:00.000Z").unwrap();
        let cutoff = now - chrono::Duration::days(ACTIVE_SESSION_LOOKBACK_DAYS);

        assert!(!should_scan_session_history(
            Some("2026-01-01T11:59:59.999Z"),
            Some(parse_datetime_utc("2026-01-01T11:59:59.999Z").unwrap()),
            cutoff,
        ));
        assert!(should_scan_session_history(None, None, cutoff));
        assert!(should_scan_session_history(
            Some("not-a-date"),
            None,
            cutoff
        ));

        // If the metadata write failed after a durable transcript append, the
        // fresh JSONL mtime keeps the authoritative history reachable.
        assert!(should_scan_session_history(
            Some("2025-12-01T00:00:00.000Z"),
            Some(parse_datetime_utc("2026-01-08T11:00:00.000Z").unwrap()),
            cutoff,
        ));

        // A maintenance turn may make metadata look fresh. The stale human
        // JSONL timestamp must still reject the session after it is opened.
        assert!(should_scan_session_history(
            Some("2026-01-08T11:00:00.000Z"),
            None,
            cutoff,
        ));
        let stale_human_history = SessionJsonlAnalysis {
            last_human_user_at: parse_datetime_utc("2025-12-01T00:00:00.000Z"),
            ..Default::default()
        };
        assert!(!is_within_active_session_lookback(
            &stale_human_history,
            now,
        ));
    }

    #[tokio::test]
    async fn memory_update_owner_keeps_ready_sidecar_alive_after_tab_detaches() {
        let session_id = "memory-owner-session";
        let tab_owner = SidecarOwner::Tab("tab-a".to_string());
        let memory_owner = SidecarOwner::Task("memory-task".to_string());
        let manager = crate::sidecar::create_sidecar_manager();
        {
            let mut sidecars = manager.lock().expect("sidecar manager lock");
            sidecars.insert_sidecar(
                session_id,
                crate::sidecar::SessionSidecar {
                    process: spawn_owner_guard_test_child(),
                    port: 31419,
                    session_id: session_id.to_string(),
                    management_id: session_id.to_string(),
                    workspace_path: PathBuf::from("/tmp/workspace"),
                    workspace_birth: None,
                    state: crate::sidecar::SidecarState::Healthy,
                    owners: HashSet::from([tab_owner.clone()]),
                    completion_claims: HashSet::new(),
                    dispatch_gate: crate::sidecar::types::DispatchGate::new(),
                    created_at: std::time::Instant::now(),
                    runtime: None,
                    runtime_source: None,
                },
            );
            assert!(sidecars.add_session_owner(session_id, memory_owner.clone()));
        }

        let owner_guard = MemoryUpdateSidecarOwnerGuard {
            manager: manager.clone(),
            session_id: session_id.to_string(),
            owner: memory_owner,
            release_on_drop: true,
        };
        {
            let mut sidecars = manager.lock().expect("sidecar manager lock");
            let release = sidecars.remove_session_owner(session_id, &tab_owner);
            assert!(
                release.summary() == (true, false),
                "the memory-update owner must keep the Sidecar alive"
            );
            assert!(sidecars.session_has_owners(session_id));
        }

        drop(owner_guard);
        wait_until_session_owner_released(&manager, session_id).await;
        assert!(
            !manager
                .lock()
                .expect("sidecar manager lock")
                .session_has_owners(session_id),
            "RAII release must remove the temporary owner and stop the ownerless Sidecar"
        );
    }

    #[tokio::test]
    async fn unconfirmed_memory_turn_retains_task_owner_for_retry_stop() {
        let session_id = "memory-owner-unconfirmed";
        let task_owner = SidecarOwner::Task("memory-task-unconfirmed".to_string());
        let manager = crate::sidecar::create_sidecar_manager();
        {
            let mut sidecars = manager.lock().expect("sidecar manager lock");
            sidecars.insert_sidecar(
                session_id,
                crate::sidecar::SessionSidecar {
                    process: spawn_owner_guard_test_child(),
                    port: 31420,
                    session_id: session_id.to_string(),
                    management_id: session_id.to_string(),
                    workspace_path: PathBuf::from("/tmp/workspace"),
                    workspace_birth: None,
                    state: crate::sidecar::SidecarState::Healthy,
                    owners: HashSet::from([task_owner.clone()]),
                    completion_claims: HashSet::new(),
                    dispatch_gate: crate::sidecar::types::DispatchGate::new(),
                    created_at: std::time::Instant::now(),
                    runtime: None,
                    runtime_source: None,
                },
            );
        }

        let mut owner_guard = MemoryUpdateSidecarOwnerGuard {
            manager: manager.clone(),
            session_id: session_id.to_string(),
            owner: task_owner.clone(),
            release_on_drop: true,
        };
        owner_guard.retain_for_task_stop();
        drop(owner_guard);

        assert!(
            manager
                .lock()
                .expect("sidecar manager lock")
                .session_has_owners(session_id),
            "an ambiguous turn must keep its Task owner until exact stop"
        );
        crate::sidecar::release_session_sidecar(&manager, session_id, &task_owner)
            .await
            .expect("retry stop releases retained owner");
    }

    #[tokio::test]
    async fn confirmed_memory_turn_releases_a_dispatch_retained_owner() {
        let session_id = "memory-owner-confirmed";
        let task_owner = SidecarOwner::Task("memory-task-confirmed".to_string());
        let manager = crate::sidecar::create_sidecar_manager();
        {
            let mut sidecars = manager.lock().expect("sidecar manager lock");
            sidecars.insert_sidecar(
                session_id,
                crate::sidecar::SessionSidecar {
                    process: spawn_owner_guard_test_child(),
                    port: 31421,
                    session_id: session_id.to_string(),
                    management_id: session_id.to_string(),
                    workspace_path: PathBuf::from("/tmp/workspace"),
                    workspace_birth: None,
                    state: crate::sidecar::SidecarState::Healthy,
                    owners: HashSet::from([task_owner.clone()]),
                    completion_claims: HashSet::new(),
                    dispatch_gate: crate::sidecar::types::DispatchGate::new(),
                    created_at: std::time::Instant::now(),
                    runtime: None,
                    runtime_source: None,
                },
            );
        }

        let mut owner_guard = MemoryUpdateSidecarOwnerGuard {
            manager: manager.clone(),
            session_id: session_id.to_string(),
            owner: task_owner,
            release_on_drop: true,
        };
        owner_guard.retain_for_task_stop();
        owner_guard.confirm_turn_settled();
        drop(owner_guard);
        wait_until_session_owner_released(&manager, session_id).await;

        assert!(
            !manager
                .lock()
                .expect("sidecar manager lock")
                .session_has_owners(session_id),
            "a confirmed terminal outcome must restore ordinary RAII release"
        );
    }

    #[test]
    fn update_window_handles_wrapping_ranges() {
        let cfg = base_config();
        assert!(is_local_time_in_window(60, &cfg));
        assert!(!is_local_time_in_window(8 * 60, &cfg));

        let mut wrapping = cfg;
        wrapping.update_window_start = "21:00".to_string();
        wrapping.update_window_end = "09:00".to_string();
        assert!(is_local_time_in_window(22 * 60, &wrapping));
        assert!(is_local_time_in_window(2 * 60, &wrapping));
        assert!(!is_local_time_in_window(12 * 60, &wrapping));
    }

    #[test]
    fn ensure_update_memory_file_accepts_empty_body_after_frontmatter_without_rewriting() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("UPDATE_MEMORY.md");
        let original = "---\ndescription: placeholder\n---\n\n   \n";
        std::fs::write(&path, original).expect("write empty file");

        ensure_update_memory_file(&path).expect("ensure file");

        assert_eq!(std::fs::read_to_string(path).unwrap(), original);
    }

    #[test]
    fn ensure_update_memory_file_accepts_zero_byte_file_without_rewriting() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("UPDATE_MEMORY.md");
        std::fs::write(&path, "").expect("write zero-byte file");

        ensure_update_memory_file(&path).expect("ensure file");

        assert_eq!(std::fs::read_to_string(path).unwrap(), "");
    }

    #[test]
    fn ensure_update_memory_file_preserves_existing_custom_instructions() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("UPDATE_MEMORY.md");
        let original =
            "---\ndescription: custom\n---\n\nWrite decisions to memory/topics/product.md.\n";
        std::fs::write(&path, original).expect("write custom file");

        ensure_update_memory_file(&path).expect("ensure file");

        assert_eq!(std::fs::read_to_string(path).unwrap(), original);
    }

    #[test]
    fn ensure_update_memory_file_creates_frontmatter_only_default() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("UPDATE_MEMORY.md");

        ensure_update_memory_file(&path).expect("ensure file");

        assert_eq!(
            std::fs::read_to_string(path).unwrap(),
            crate::workspace_files::memory_rules::default_update_memory_content()
        );
    }

    #[test]
    fn ensure_update_memory_file_rejects_directory() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("UPDATE_MEMORY.md");
        std::fs::create_dir(&path).expect("create directory collision");

        let error = ensure_update_memory_file(&path).expect_err("directory must fail closed");

        assert!(error.contains("directory"));
    }

    #[cfg(unix)]
    #[test]
    fn ensure_update_memory_file_rejects_symlink() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().expect("tempdir");
        let target = dir.path().join("target.md");
        let path = dir.path().join("UPDATE_MEMORY.md");
        std::fs::write(&target, "custom").expect("write target");
        symlink(&target, &path).expect("create symlink");

        let error = ensure_update_memory_file(&path).expect_err("symlink must fail closed");

        assert!(error.contains("symlink"));
        assert_eq!(std::fs::read_to_string(target).unwrap(), "custom");
    }

    #[test]
    fn disk_reconcile_uses_agent_enabled_as_the_proactive_memory_gate() {
        let mut disabled = base_config();
        disabled.enabled = false;
        let agents = collect_disk_memory_auto_update_agents(
            vec![
                runtime_agent("missing", "/tmp/missing", None),
                runtime_agent("enabled", "/tmp/enabled", Some(base_config())),
                paused_runtime_agent("agent-paused", "/tmp/paused", Some(base_config())),
                runtime_agent("memory-disabled", "/tmp/disabled", Some(disabled)),
            ],
            non_team_mode,
        );

        assert_eq!(agents.len(), 3);
        assert_eq!(agents[0].request.agent_id, "enabled");
        assert!(
            agents[0]
                .request
                .memory_auto_update
                .as_ref()
                .unwrap()
                .enabled
        );
        assert_eq!(agents[1].request.agent_id, "agent-paused");
        assert!(agents[1].request.memory_auto_update.is_none());
        assert_eq!(agents[2].request.agent_id, "memory-disabled");
        assert!(
            !agents[2]
                .request
                .memory_auto_update
                .as_ref()
                .unwrap()
                .enabled
        );
    }

    #[tokio::test]
    async fn team_memory_scan_and_dispatch_follow_the_current_project_and_chat() {
        use serde_json::json;
        if !crate::session_index::run_in_empty_profile() {
            return;
        }
        let root = crate::app_dirs::myagents_data_dir().unwrap();
        let path = root.join("projects/team");
        let dir = path.to_str().unwrap();
        let write = |name: &str, value: &Value| {
            let file = root.join(name);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, serde_json::to_vec(value).unwrap()).unwrap();
        };
        std::fs::create_dir_all(&path).unwrap();
        let mut projects = json!([
            {"id":"p","path":path,"agentId":"a","purpose":"team-ai"},
            {"id":"foreign","path":root.join("projects/other"),"agentId":"b"}
        ]);
        let mut config = json!({"agentChannelIndependenceMigrationV1":true, "agents":[
            {"id":"a","name":"Team","enabled":false,"teamPrimary":true,"primarySessionId":"main",
                "channels":[{"id":"channel","type":"feishu","enabled":true}]},
            {"id":"b","name":"Other","enabled":false,
                "channels":[{"id":"foreign","type":"feishu","enabled":true}]}
        ]});
        write("projects.json", &projects);
        write("config.json", &config);
        let task = managed_memory_task("a", dir);
        let (workspace, settings) = load_memory_update_workspace("a", dir).unwrap();
        assert!(settings.enabled);
        assert!(load_disk_memory_auto_update_agents()
            .unwrap()
            .iter()
            .any(|agent| {
                agent.request.agent_id == "a"
                    && agent
                        .request
                        .memory_auto_update
                        .as_ref()
                        .is_some_and(|cfg| cfg.enabled)
            }));
        let peer = |id: &str, kind: &str, source: &str| {
            json!({
                "sessionId":id, "sessionKey":format!("agent:a:feishu:{kind}:{source}"),
                "sourceType":kind, "sourceId":source, "workspacePath":dir,
                "messageCount":3, "metadataIndexed":true, "lastActive":Utc::now()
            })
        };
        let health = |sessions: Value| {
            let mut state = json!(crate::im::types::ImHealthState::default());
            state["activeSessions"] = sessions;
            state
        };
        let private = peer("dm", "private", "one");
        let group = peer("group", "group", "room");
        let routes = "agents/a/channels/channel/state.json";
        write(
            routes,
            &health(json!([
                private,
                group,
                peer("wrong-hash", "private", "two")
            ])),
        );
        write(
            "agents/b/channels/foreign/state.json",
            &health(json!([peer("other-agent", "group", "other")])),
        );
        let team = crate::im::primary_session::team_scope("a");
        // Existing history-context wire identity for the private chat.
        let dm = "peer:c7a08772fc93cdcaff27f902878815bf4e725d4e455625d6c0ec112774725410";
        let row = |id: &str, origin: &str, history: &str| {
            json!({
                "id":id,"transcriptFormat":2,"agentDir":dir,"projectId":"p","origin":{"kind":origin},"historyScope":history
            })
        };
        let rows = json!([
            row("main","desktop",&team),
            row("previous","desktop",&team),
            row("personal","desktop","primary"),
            row("worker","automation",&team),
            row("dm","agent-channel",dm),
            row("group","agent-channel","deny"),
            row("wrong-hash","agent-channel",dm),
            row("old-group","agent-channel","deny"),
            row("other-agent","agent-channel","deny"),
            {"id":"unknown","agentDir":dir},
            {"id":"old-timestamp","agentDir":dir,"lastActiveAt":123},
            {"id":"malformed","agentDir":dir,"transcriptFormat":2,"lastActiveAt":false}
        ]);
        crate::session_index::seed(&root, &rows);
        std::fs::create_dir_all(root.join("sessions-v2")).unwrap();
        let messages = (0..3).map(|i| format!("{}\n", json!({"id":i.to_string(),"role":"user","content":"question","timestamp":Utc::now() - chrono::Duration::hours(1)}))).collect::<String>();
        for row in rows.as_array().unwrap() {
            let file = root
                .join("sessions-v2")
                .join(format!("{}.jsonl", row["id"].as_str().unwrap()));
            crate::session_transcript::v2_fixture::write(file, &messages).unwrap();
        }
        let candidates = collect_candidates(
            &root,
            &workspace,
            &settings,
            &mut MemoryAutoUpdateBatchSummary::default(),
            None,
            None,
        )
        .await
        .unwrap();
        let mut ids = candidates
            .iter()
            .map(|item| item.id.as_str())
            .collect::<Vec<_>>();
        ids.sort();
        assert_eq!(ids, ["dm", "group", "main"]);
        for item in &candidates {
            assert!(item
                .still_current(&root, &workspace, None, None)
                .await
                .unwrap());
            assert!(can_dispatch_memory_update(&task, &item.id, None, None).await);
        }
        let can_run = |id| can_dispatch_memory_update(&task, id, None, None);
        let mixed = candidates.iter().find(|item| item.id == "group").unwrap();
        write(
            routes,
            &health(json!([private, peer("group", "group", "changed")])),
        );
        assert!(!mixed
            .still_current(&root, &workspace, None, None)
            .await
            .unwrap());
        write(
            routes,
            &health(json!([private, peer("new", "group", "room")])),
        );
        assert!(!can_run("group").await);
        write(
            routes,
            &health(json!([private, peer("dm", "group", "room")])),
        );
        assert!(!can_run("dm").await);

        let mut changed = rows.clone();
        changed[0]["projectId"] = json!("foreign");
        crate::session_index::seed(&root, &changed);
        assert!(!can_run("main").await);
        crate::session_index::seed(&root, &rows);
        config["agents"][0]["primarySessionId"] = json!("previous");
        write("config.json", &config);
        assert!(!can_run("main").await);
        assert!(can_run("previous").await);
        config["agents"][0]["memoryAutoUpdate"] = json!({"enabled":false});
        write("config.json", &config);
        assert!(!can_run("previous").await);
        config["agents"][0]["memoryAutoUpdate"]["enabled"] = json!(true);
        write("config.json", &config);
        projects[0]["archivedAt"] = json!("2026-12-01");
        write("projects.json", &projects);
        assert!(!can_run("previous").await);
        projects[0]["archivedAt"] = Value::Null;
        projects[0]["purpose"] = json!("agent");
        config["agents"][0]["enabled"] = json!(true);
        config["agents"][0]["teamPrimary"] = json!(false);
        config["agents"][0]["primarySessionId"] = json!("personal");
        write("projects.json", &projects);
        write("config.json", &config);
        assert!(can_run("personal").await);
        assert!(!can_run("previous").await);
        assert!(!can_run("dm").await);
        assert!(!can_run("group").await);
    }

    #[test]
    fn configure_request_uses_exact_agent_id_not_shared_workspace_order() {
        let mut first_config = base_config();
        first_config.interval_hours = 1;
        let mut exact_config = base_config();
        exact_config.interval_hours = 24;
        let disk_agents = collect_disk_memory_auto_update_agents(
            vec![
                runtime_agent("agent-first", "/repo/current", Some(first_config)),
                runtime_agent("agent-exact", "/repo/current", Some(exact_config)),
            ],
            non_team_mode,
        );
        let stale_request = ConfigureMemoryAutoUpdateTaskRequest {
            agent_id: "agent-exact".to_string(),
            workspace_path: "/repo/old".to_string(),
            memory_auto_update: None,
            heartbeat: None,
        };

        let resolved = authoritative_configure_request(stale_request, disk_agents);

        assert_eq!(resolved.agent_id, "agent-exact");
        assert_eq!(resolved.workspace_path, "/repo/current");
        assert_eq!(resolved.memory_auto_update.unwrap().interval_hours, 24);
    }

    #[test]
    fn configure_request_fails_closed_when_exact_agent_has_no_memory_config() {
        let disk_agents = collect_disk_memory_auto_update_agents(
            vec![runtime_agent(
                "agent-other",
                "/repo/shared",
                Some(base_config()),
            )],
            non_team_mode,
        );
        let stale_request = ConfigureMemoryAutoUpdateTaskRequest {
            agent_id: "agent-exact".to_string(),
            workspace_path: "/repo/shared".to_string(),
            memory_auto_update: Some(base_config()),
            heartbeat: None,
        };

        let resolved = authoritative_configure_request(stale_request, disk_agents);

        assert_eq!(resolved.agent_id, "agent-exact");
        assert!(resolved.memory_auto_update.is_none());
    }

    #[test]
    fn batch_config_lookup_uses_exact_agent_id_and_proactive_gate() {
        let mut first_config = base_config();
        first_config.interval_hours = 1;
        let mut exact_config = base_config();
        exact_config.interval_hours = 24;

        let resolved = enabled_memory_auto_update_agent_by_id(
            "agent-exact",
            vec![
                runtime_agent("agent-first", "/repo/shared", Some(first_config)),
                runtime_agent("agent-exact", "/repo/shared", Some(exact_config)),
            ],
            non_team_mode,
        )
        .expect("exact Agent is eligible");

        assert_eq!(resolved.0.resolved_workspace_path, "/repo/shared");
        assert_eq!(resolved.1.interval_hours, 24);

        assert!(enabled_memory_auto_update_agent_by_id(
            "agent-exact",
            vec![paused_runtime_agent(
                "agent-exact",
                "/repo/shared",
                Some(base_config()),
            )],
            non_team_mode,
        )
        .is_none());

        assert!(enabled_memory_auto_update_agent_by_id(
            "agent-exact",
            vec![runtime_agent(
                "agent-exact",
                "/repo/shared",
                Some(base_config()),
            )],
            |_| AgentWorkspaceMode::Standard,
        )
        .is_none());
    }

    #[test]
    fn managed_tasks_are_isolated_by_agent_id_even_on_the_same_workspace() {
        let task_a = managed_memory_task("agent-a", "/repo/shared");
        let task_b = managed_memory_task("agent-b", "/repo/shared");

        assert!(is_managed_memory_task_for_agent(&task_a, "agent-a"));
        assert!(!is_managed_memory_task_for_agent(&task_b, "agent-a"));
        assert!(is_managed_memory_task_for_agent(&task_b, "agent-b"));
    }
}
