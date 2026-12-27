use std::time::Instant;

use tauri::{AppHandle, Manager};
use uuid::Uuid;

use crate::sidecar::{
    execute_cron_task, release_session_sidecar, CronExecutePayload, ManagedSidecarManager,
    SidecarOwner, TaskSidecarAccess,
};
use crate::task::{Task, TaskExecutionMode, TaskRunMode, TaskStatus};
use crate::session_metadata::{current_project_workspace, persisted_session_workspace, SessionWorkspace};
use crate::{ulog_error, ulog_warn};

#[derive(Debug)]
pub struct TaskExecutionOutcome {
    pub success: bool,
    pub turn_dispatched: bool,
    pub interrupted_startup: Option<crate::sidecar::RuntimeStartupFailure>,
    pub termination_unconfirmed: bool,
    pub error: Option<String>,
    pub failure_retryable: bool,
    pub ai_exit_reason: Option<String>,
    pub output_text: Option<String>,
    pub session_id: Option<String>,
    pub duration_ms: u64,
}

/// Structured failure for errors that happen before SessionEngine can return
/// a terminal response. Scheduler policy consumes `retryable` directly and
/// never classifies localized error strings.
#[derive(Debug, Clone)]
pub struct TaskExecutionFailure {
    pub message: String,
    pub retryable: bool,
}

impl TaskExecutionFailure {
    fn permanent(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            retryable: false,
        }
    }

    fn retryable(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            retryable: true,
        }
    }
}

fn run_mode(task: &Task) -> TaskRunMode {
    task.run_mode.unwrap_or(TaskRunMode::NewSession)
}

pub(crate) fn select_execution_session(task: &Task) -> String {
    if run_mode(task) == TaskRunMode::SingleSession {
        if let Some(session_id) = task
            .preselected_session_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            return session_id.to_string();
        }
        if let Some(session_id) = task.session_ids.first() {
            return session_id.clone();
        }
    }
    Uuid::new_v4().to_string()
}

pub(crate) fn uses_session_engine(task: &Task) -> bool {
    task.managed_kind.as_deref() != Some(crate::task::MANAGED_KIND_MEMORY_AUTO_UPDATE_BATCH)
}

pub(crate) fn task_execution_workspace(task: &Task, existing_session_id: Option<&str>) -> Result<SessionWorkspace, String> {
    if let Some(session) = existing_session_id.and_then(persisted_session_workspace) {
        crate::session_metadata::validate_session_primary_directory(&session.agent_dir)?;
        return Ok(session);
    }
    if task.managed_kind.is_none() && task.executor == crate::task::TaskExecutor::Agent {
        if let Some(workspace) = current_project_workspace(&task.workspace_id)? {
            return Ok(workspace);
        }
        if Uuid::parse_str(&task.workspace_id).is_ok() {
            return Err("Task Agent workspace no longer exists".to_string());
        }
    }
    Ok(SessionWorkspace { agent_dir: task.workspace_path.clone(), project_id: None, related_workspace_paths: Vec::new() })
}

fn schedule_kind(task: &Task) -> Option<String> {
    match task.execution_mode {
        TaskExecutionMode::Once | TaskExecutionMode::Scheduled => Some("at".to_string()),
        TaskExecutionMode::Recurring if task.cron_expression.is_some() => Some("cron".to_string()),
        TaskExecutionMode::Recurring => Some("every".to_string()),
        TaskExecutionMode::Loop => None,
    }
}

fn interrupted_startup(
    response: &crate::sidecar::CronExecuteResponse,
    before: &crate::system_power::PowerSnapshot,
    after: &crate::system_power::PowerSnapshot,
) -> Option<crate::sidecar::RuntimeStartupFailure> {
    let failure = response.startup_failure.as_ref()?;
    let slept = after.interrupted(
        before,
        failure.started_at_ms,
        failure.elapsed_ms,
        failure.timeout_ms,
    );
    crate::ulog_info!(
        "[task] startup elapsedMs={} timeoutMs={} interruptedBySleep={}",
        failure.elapsed_ms,
        failure.timeout_ms,
        slept
    );
    // In particular a legacy/missing dispatch receipt cannot authorize a replay.
    (slept
        && failure.reason == "timeout"
        && !response.success
        && response.status == Some(503)
        && response.turn_dispatched == Some(false)
        && !response.termination_unconfirmed)
        .then(|| failure.clone())
}

fn response_failure_retryable(success: bool, code: Option<&str>, status: Option<u16>) -> bool {
    success
        || (!matches!(
            code,
            Some("configuration_failed" | "scenario_failed" | "session_bind_failed")
        ) && status.is_none_or(|status| {
            status == 408 || status == 409 || status == 425 || status == 429 || status >= 500
        }))
}

pub(crate) fn retain_owner_between_runs(task: &Task, session_materialized: bool) -> bool {
    session_materialized
        && run_mode(task) == TaskRunMode::SingleSession
        && task.status == TaskStatus::Running
}

async fn release_task_owner(sidecar: &ManagedSidecarManager, task_id: &str, session_id: &str) {
    if let Err(error) = release_session_sidecar(
        sidecar,
        session_id,
        &SidecarOwner::Task(task_id.to_string()),
    )
    .await
    {
        ulog_warn!(
            "[task] failed to release Task owner task={} session={}: {}",
            task_id,
            session_id,
            error
        );
    }
}

fn memory_evolution_target<'a>(
    agents: &'a [crate::im::AgentConfigRust],
    agent_id: &str,
) -> Option<(
    &'a crate::im::AgentConfigRust,
    crate::im::types::AgentWorkspaceMode,
)> {
    let agent = agents.iter().find(|agent| agent.id == agent_id)?;
    let mode = crate::im::primary_session::effective_mode(agent_id, agent.enabled);
    agent
        .memory_evolution_enabled_for(mode)
        .then_some((agent, mode))
}

pub(crate) async fn execute_managed_task(
    handle: &AppHandle,
    task: &Task,
    queue_id: &str,
) -> Result<TaskExecutionOutcome, TaskExecutionFailure> {
    let started = Instant::now();
    if task.managed_kind.as_deref() != Some(crate::task::MANAGED_KIND_MEMORY_AUTO_UPDATE_BATCH) {
        return Err(TaskExecutionFailure::permanent(format!(
            "task {} requires a reserved execution Session",
            task.id
        )));
    }
    let batch = crate::memory_auto_update::run_managed_task_batch(handle, task, queue_id)
        .await
        .map_err(TaskExecutionFailure::retryable)?;
    Ok(TaskExecutionOutcome {
        success: batch.success,
        turn_dispatched: true,
        interrupted_startup: None,
        termination_unconfirmed: batch.termination_unconfirmed,
        error: batch.scan_error.map(str::to_owned).or_else(|| {
            batch.termination_unconfirmed
                .then(|| "Memory update turn termination was not confirmed".to_string())
        }),
        failure_retryable: !batch.termination_unconfirmed,
        ai_exit_reason: None,
        output_text: Some(batch.output_text),
        session_id: None,
        duration_ms: started.elapsed().as_millis() as u64,
    })
}

pub(crate) async fn execute_task(
    handle: &AppHandle,
    task: &Task,
    queue_id: &str,
    session_id: String,
    initialize_session: bool,
    access: TaskSidecarAccess,
    activation: Option<crate::task_trigger::TaskActivationPayload>,
    activation_workspace: Option<SessionWorkspace>,
    scheduled: bool,
) -> Result<TaskExecutionOutcome, TaskExecutionFailure> {
    let started = Instant::now();
    let workspace = match (initialize_session, activation_workspace) {
        (true, Some(snapshot)) => snapshot,
        (true, None) => task_execution_workspace(task, None)
            .map_err(TaskExecutionFailure::permanent)?,
        (false, snapshot) => {
            let current = task_execution_workspace(task, Some(session_id.as_str()))
                .map_err(TaskExecutionFailure::permanent)?;
            if snapshot.as_ref().is_some_and(|checked| checked != &current) {
                return Err(TaskExecutionFailure::permanent(
                    "The Task Session binding changed after the Detector ran".to_string(),
                ));
            }
            current
        }
    };
    crate::session_metadata::validate_session_primary_directory(&workspace.agent_dir)
        .map_err(TaskExecutionFailure::permanent)?;

    let is_memory_evolution = matches!(
        task.managed_kind.as_deref(),
        Some(crate::task::MANAGED_KIND_MEMORY_GARDENER)
            | Some(crate::task::MANAGED_KIND_MEMORY_MOLT)
    );
    if is_memory_evolution {
        let agents = crate::im::read_agent_configs_from_disk();
        let target_agent_id = crate::im::agent_id_for_project(&task.workspace_id).or_else(|| {
            agents
                .iter()
                .any(|agent| agent.id == task.workspace_id)
                .then(|| task.workspace_id.clone())
        });
        let Some((_, mode)) = target_agent_id
            .as_deref()
            .and_then(|agent_id| memory_evolution_target(&agents, agent_id))
            .filter(|(agent, _)| {
                !crate::im::is_agent_workspace_archived(agent)
                    && crate::cron_task::normalize_path(&agent.resolved_workspace_path)
                        == crate::cron_task::normalize_path(&workspace.agent_dir)
            })
        else {
            return Ok(TaskExecutionOutcome {
                success: true,
                turn_dispatched: false,
                interrupted_startup: None,
                termination_unconfirmed: false,
                error: None,
                failure_retryable: false,
                ai_exit_reason: Some("proactive-agent-disabled".to_string()),
                output_text: Some(
                    "Memory evolution is disabled or its workspace is no longer active."
                        .to_string(),
                ),
                session_id: None,
                duration_ms: started.elapsed().as_millis() as u64,
            });
        };
        crate::workspace_files::memory_rules::ensure_memory_rules_for_mode(
            &workspace.agent_dir,
            mode,
        )
        .map_err(|error| {
            TaskExecutionFailure::permanent(format!("ensure memory rule substrate: {error}"))
        })?;
    }

    let sidecar = handle
        .try_state::<ManagedSidecarManager>()
        .ok_or_else(|| TaskExecutionFailure::permanent("SidecarManager state not available"))?;
    let prompt = crate::task::build_dispatch_prompt(&task.id)
        .await
        .ok_or_else(|| {
            TaskExecutionFailure::permanent(format!("task {} disappeared before dispatch", task.id))
        })?
        .map_err(TaskExecutionFailure::permanent)?;
    let effective_run_mode = run_mode(task);
    let payload = CronExecutePayload {
        task_id: task.id.clone(),
        queue_id: queue_id.to_string(),
        scheduled,
        fixed_session: task.automation.as_ref().is_some_and(|m| m.fixed_session),
        budget: task.end_conditions.clone(),
        progress: task
            .automation
            .as_ref()
            .and_then(|meta| meta.progress.clone()),
        prompt,
        managed_kind: task.managed_kind.clone(),
        initialize_session,
        workspace_snapshot: initialize_session.then(|| workspace.clone()),
        session_id: Some(session_id.clone()),
        ai_can_exit: Some(
            scheduled
                && task
                    .end_conditions
                    .as_ref()
                    .is_some_and(|conditions| conditions.ai_can_exit),
        ),
        permission_mode: Some(task.permission_mode.clone().unwrap_or_default()),
        model: initialize_session.then(|| task.model.clone()).flatten(),
        provider_id: initialize_session
            .then(|| task.provider_id.clone())
            .flatten(),
        runtime: initialize_session.then(|| task.runtime.clone()).flatten(),
        runtime_config: initialize_session
            .then(|| task.runtime_config.clone())
            .flatten(),
        mcp_enabled_servers: initialize_session
            .then(|| task.mcp_enabled_servers.clone())
            .flatten(),
        run_mode: Some(match effective_run_mode {
            TaskRunMode::SingleSession => "single_session".to_string(),
            TaskRunMode::NewSession => "new_session".to_string(),
        }),
        interval_minutes: task.interval_minutes,
        execution_number: Some(task.execution_count.saturating_add(1)),
        schedule_kind: schedule_kind(task),
        activation_event: activation,
    };

    let before = crate::system_power::PowerSnapshot::capture();
    let result = execute_cron_task(
        handle,
        &sidecar,
        &workspace.agent_dir,
        payload,
        access,
    )
    .await;
    let response = result.map_err(|error| {
        ulog_error!(
            "[task] execution transport failed task={}: {}",
            task.id,
            error
        );
        TaskExecutionFailure::retryable(error)
    })?;
    let failure_retryable =
        response_failure_retryable(response.success, response.code.as_deref(), response.status);
    Ok(TaskExecutionOutcome {
        success: response.success,
        turn_dispatched: response.turn_dispatched.unwrap_or(false),
        interrupted_startup: interrupted_startup(&response, &before, &crate::system_power::PowerSnapshot::capture()),
        termination_unconfirmed: response.termination_unconfirmed,
        error: response.error,
        failure_retryable,
        ai_exit_reason: response
            .ai_requested_exit
            .unwrap_or(false)
            .then_some(response.exit_reason)
            .flatten(),
        output_text: response.output_text,
        session_id: response.session_id.or(Some(session_id)),
        duration_ms: started.elapsed().as_millis() as u64,
    })
}


pub async fn release_task_sessions(
    handle: &AppHandle,
    task: &Task,
    active_session_id: Option<&str>,
) {
    let Some(sidecar) = handle.try_state::<ManagedSidecarManager>() else {
        return;
    };
    let retained_session = (run_mode(task) == TaskRunMode::SingleSession)
        .then(|| {
            task.preselected_session_id
                .as_deref()
                .or_else(|| task.session_ids.first().map(String::as_str))
        })
        .flatten();
    let mut sessions = Vec::new();
    for session_id in [active_session_id, retained_session].into_iter().flatten() {
        if sessions.iter().all(|existing| *existing != session_id) {
            sessions.push(session_id);
        }
    }
    for session_id in sessions {
        release_task_owner(&sidecar, &task.id, session_id).await;
    }
}

/// Admission and successful cancellation are independent facts. Keep both
/// even when the Sidecar reports a failed stop with an HTTP error status.
#[derive(Debug)]
pub struct TaskStopReceipt {
    pub admitted: bool,
    pub result: Result<(), String>,
}

impl TaskStopReceipt {
    pub fn idle() -> Self {
        Self { admitted: false, result: Ok(()) }
    }
}

pub async fn stop_task_turn(
    handle: &AppHandle,
    task: &Task,
    active_session_id: Option<&str>,
    queue_id: &str,
) -> Result<TaskStopReceipt, String> {
    let Some(session_id) = active_session_id else {
        return Ok(TaskStopReceipt::idle());
    };
    let Some(sidecar) = handle.try_state::<ManagedSidecarManager>() else {
        return Err("SidecarManager state not available".to_string());
    };
    let client = crate::local_http::builder()
        .timeout(std::time::Duration::from_secs(65))
        .build()
        .map_err(|error| format!("build Task stop client: {error}"))?;
    let port = sidecar
        .lock()
        .map_err(|error| format!("Sidecar lock poisoned: {error}"))?
        .get_session_port(session_id);
    let Some(port) = port else {
        return Ok(TaskStopReceipt::idle());
    };
    let response = client
        .post(format!("http://127.0.0.1:{port}/task/stop"))
        .json(&serde_json::json!({ "taskId": task.id, "queueId": queue_id }))
        .send()
        .await
        .map_err(|error| format!("request /task/stop: {error}"))?;
    let status = response.status();
    let body = response
        .text()
        .await
        .map_err(|error| format!("read /task/stop response: {error}"))?;
    parse_task_stop_receipt(status, &body)
}

fn parse_task_stop_receipt(
    status: reqwest::StatusCode,
    body: &str,
) -> Result<TaskStopReceipt, String> {
    let payload: serde_json::Value = serde_json::from_str(body)
        .map_err(|error| format!("parse /task/stop response: {error}"))?;
    let admitted = payload.get("turnDispatched").and_then(|v| v.as_bool()) == Some(true);
    let result = if status.is_success() && payload.get("success").and_then(|v| v.as_bool()) == Some(true) {
        Ok(())
    } else {
        Err(payload
            .get("error")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("SessionEngine did not confirm the Task-scoped stop")
            .to_string())
    };
    Ok(TaskStopReceipt { admitted, result })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn single_session_task(session_id: &str) -> Task {
        serde_json::from_value(serde_json::json!({
            "id": "task-1",
            "name": "test",
            "executor": "agent",
            "workspaceId": "workspace",
            "workspacePath": "/tmp/workspace",
            "executionMode": "recurring",
            "runMode": "single-session",
            "preselectedSessionId": session_id,
            "sessionIds": [],
            "status": "running",
            "tags": [],
            "createdAt": 1,
            "updatedAt": 1,
            "statusHistory": [],
            "dispatchOrigin": "direct"
        }))
        .unwrap()
    }

    fn memory_evolution_agent(
        master_enabled: bool,
        child_enabled: bool,
    ) -> crate::im::AgentConfigRust {
        let mut agent: crate::im::AgentConfigRust = serde_json::from_value(serde_json::json!({
            "id": "agent-1",
            "name": "Agent",
            "enabled": master_enabled,
            "permissionMode": "auto",
            "memoryEvolution": { "enabled": child_enabled },
            "channels": []
        }))
        .unwrap();
        agent.resolved_workspace_path = "/tmp/workspace".to_string();
        agent
    }

    #[test]
    fn memory_evolution_requires_both_master_and_child_switches() {
        assert!(
            memory_evolution_target(&[memory_evolution_agent(true, true)], "agent-1",).is_some()
        );
        assert!(
            memory_evolution_target(&[memory_evolution_agent(false, true)], "agent-1",).is_none()
        );
        assert!(
            memory_evolution_target(&[memory_evolution_agent(true, false)], "agent-1",).is_none()
        );
        assert!(
            memory_evolution_target(&[memory_evolution_agent(true, true)], "agent-2",).is_none()
        );
    }

    #[test]
    fn single_session_execution_reuses_its_preselected_session() {
        let session_id = select_execution_session(&single_session_task("session-1"));
        assert_eq!(session_id, "session-1");
    }

    #[test]
    fn new_session_execution_never_reuses_a_previous_run_session() {
        let mut task = single_session_task("unused");
        task.run_mode = Some(TaskRunMode::NewSession);
        task.preselected_session_id = None;
        task.session_ids = vec!["run-1".to_string(), "run-2".to_string()];

        let selected = select_execution_session(&task);

        assert_ne!(selected, "run-1");
        assert_ne!(selected, "run-2");
        assert!(Uuid::parse_str(&selected).is_ok());
    }

    #[test]
    fn managed_batch_does_not_use_the_session_engine() {
        let mut task = single_session_task("unused");
        task.managed_kind = Some(crate::task::MANAGED_KIND_MEMORY_AUTO_UPDATE_BATCH.to_string());

        assert!(!uses_session_engine(&task));

        task.managed_kind = None;
        assert!(uses_session_engine(&task));
    }

    #[test]
    fn startup_timeout_requires_explicit_undispatched_receipt_and_confirmed_termination() {
        let (before, after, start) = crate::system_power::PowerSnapshot::simulated_sleep();
        let mut response: crate::sidecar::CronExecuteResponse =
            serde_json::from_value(serde_json::json!({
                "success": false, "turnDispatched": false, "status": 503,
                "startupFailure": { "phase": "session/new", "reason": "timeout", "startedAtMs": start,
                    "elapsedMs": 95_370, "timeoutMs": 60_000 }
            }))
            .unwrap();
        let eligible = |result: &crate::sidecar::CronExecuteResponse| {
            interrupted_startup(result, &before, &after).is_some()
        };
        assert!(eligible(&response));
        for receipt in [Some(true), None] {
            response.turn_dispatched = receipt;
            assert!(!eligible(&response));
        }
        response.turn_dispatched = Some(false);
        response.termination_unconfirmed = true;
        assert!(!eligible(&response));
        response.termination_unconfirmed = false;
        for reason in ["cancelled", "exited", "unknown"] {
            response.startup_failure.as_mut().unwrap().reason = reason.into();
            assert!(!eligible(&response));
        }
        response.startup_failure = None;
        assert!(!eligible(&response));
    }

    #[test]
    fn structured_response_classifies_retryable_and_permanent_failures() {
        for (code, status) in [
            (None, Some(408)),
            (None, Some(409)),
            (None, Some(425)),
            (None, Some(429)),
            (None, Some(500)),
        ] {
            assert!(response_failure_retryable(false, code, status));
        }
        for (code, status) in [
            (Some("configuration_failed"), Some(503)),
            (Some("scenario_failed"), Some(500)),
            (Some("session_bind_failed"), Some(409)),
            (None, Some(400)),
            (None, Some(401)),
            (None, Some(403)),
            (None, Some(404)),
        ] {
            assert!(!response_failure_retryable(false, code, status));
        }
        assert!(response_failure_retryable(true, None, Some(200)));
    }

    #[test]
    fn stopped_single_session_run_does_not_retain_task_owner() {
        let mut task = single_session_task("session-1");
        task.status = TaskStatus::Stopped;
        assert!(!retain_owner_between_runs(&task, true));

        task.status = TaskStatus::Running;
        assert!(retain_owner_between_runs(&task, true));
        assert!(
            !retain_owner_between_runs(&task, false),
            "an unmaterialized creator must release its owner so the next Task can retry birth"
        );
    }

    #[test]
    fn task_stop_requires_session_engine_confirmation() {
        for (payload, admitted) in [
            (r#"{"success":true,"alreadyStopped":true}"#, false),
            (r#"{"success":true,"turnDispatched":false}"#, false),
            (r#"{"success":true,"turnDispatched":true}"#, true),
        ] {
            let receipt = parse_task_stop_receipt(reqwest::StatusCode::OK, payload).unwrap();
            assert_eq!(receipt.admitted, admitted);
            assert!(receipt.result.is_ok());
        }
        let failed = parse_task_stop_receipt(
            reqwest::StatusCode::INTERNAL_SERVER_ERROR,
            r#"{"success":false,"turnDispatched":true,"error":"runtime refused to stop"}"#,
        ).unwrap();
        assert!(failed.admitted);
        assert_eq!(failed.result.unwrap_err(), "runtime refused to stop");
    }
}
