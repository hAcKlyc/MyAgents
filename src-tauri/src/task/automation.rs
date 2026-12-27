//! Shared schedule invariants for Task creation, editing, dispatch and recovery.
use super::{now_ms, Task, TaskEndConditions, TaskExecutionMode, TaskStatus, TaskUpdateInput};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Automation {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub creation: Option<Creation>,
    pub fixed_session: bool,
    pub first_after_interval: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress: Option<String>,
    /// Persisted with Session admission and consumed with settlement. On
    /// restart an orphan is charged once and cannot re-arm its old timer.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub admitted_trigger: Option<super::TaskExecutionTrigger>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending: Option<TurnRequest>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_decision: Option<String>,
    #[serde(skip)]
    pub replayed: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Creation {
    pub key_digest: String,
    pub request_digest: String,
    pub target_at: Option<i64>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct BudgetPatch {
    pub deadline: Option<i64>,
    pub remaining: Option<u32>,
    pub max_executions: Option<u32>,
    pub ai_can_exit: Option<bool>,
    pub clear_deadline: bool,
    pub clear_max_executions: bool,
}

impl BudgetPatch {
    pub fn apply(&self, task: &mut Task) -> Result<(), String> {
        if (self.clear_deadline && self.deadline.is_some())
            || self.remaining.is_some() && self.max_executions.is_some()
            || (self.clear_max_executions
                && (self.max_executions.is_some() || self.remaining.is_some()))
            || self.remaining == Some(0)
            || self.max_executions == Some(0)
        {
            return Err("TASK_BUDGET_INVALID: conflicting or zero execution limits".into());
        }
        let end = task.end_conditions.get_or_insert_with(Default::default);
        if self.clear_deadline || self.deadline.is_some() {
            end.deadline = self.deadline;
        }
        if self.clear_max_executions || self.max_executions.is_some() {
            end.max_executions = self.max_executions;
        }
        if let Some(n) = self.remaining {
            end.max_executions = Some(
                task.execution_count
                    .checked_add(n)
                    .ok_or("Execution limit overflow")?,
            );
        }
        if let Some(exit) = self.ai_can_exit {
            end.ai_can_exit = exit;
        }
        if *end == TaskEndConditions::default() {
            task.end_conditions = None;
        }
        Ok(())
    }
}

impl Task {
    pub fn validate_timing(&self) -> Result<(), String> {
        let cron = self
            .cron_expression
            .as_deref()
            .filter(|s| !s.trim().is_empty());
        let interval = self.interval_minutes;
        let timer = self.start_at.is_some() || self.recurring_window.is_some();
        let invalid = "TASK_SCHEDULE_INVALID: choose exactly one of now, dispatchAt, intervalMinutes or cronExpression";
        if self.cron_timezone.is_some() && cron.is_none() || timer && interval.is_none() {
            return Err(
                "TASK_SCHEDULE_INVALID: timezone needs cron, startAt needs intervalMinutes".into(),
            );
        }
        match self.execution_mode {
            TaskExecutionMode::Once | TaskExecutionMode::Scheduled => {
                if self.execution_mode == TaskExecutionMode::Scheduled && self.dispatch_at.is_none()
                {
                    return Err("Scheduled task requires dispatchAt".into());
                }
                if self.execution_mode == TaskExecutionMode::Once && self.dispatch_at.is_some()
                    || interval.is_some()
                    || cron.is_some()
                {
                    return Err(invalid.into());
                }
                if let Some(at) = self.dispatch_at {
                    chrono::DateTime::from_timestamp_millis(at).ok_or("Invalid dispatchAt")?;
                }
            }
            TaskExecutionMode::Recurring => {
                if self.dispatch_at.is_some() || interval.is_some() == cron.is_some() {
                    return Err(invalid.into());
                }
                if let Some(expr) = cron {
                    crate::cron_task::validate_cron_expression(
                        expr,
                        self.cron_timezone.as_deref(),
                    )?;
                }
                if interval.is_some_and(|m| m < 5) {
                    return Err("Interval must be at least 5 minutes".into());
                }
                if let Some(first) = self.start_at.as_ref() {
                    chrono::DateTime::parse_from_rfc3339(first).map_err(|_| "Invalid startAt")?;
                }
            }
            TaskExecutionMode::Loop => return Err("Legacy Loop tasks are retired".into()),
        }
        Ok(())
    }

    pub fn limit_reason(&self, now: i64) -> Option<&'static str> {
        let end = self.end_conditions.as_ref()?;
        match (
            end.deadline.is_some_and(|d| d <= now),
            end.max_executions
                .is_some_and(|n| self.execution_count >= n),
        ) {
            (true, true) => Some("deadline and execution limit reached"),
            (true, false) => Some("deadline reached"),
            (false, true) => Some("execution limit reached"),
            _ => None,
        }
    }

    // Validate a deliberate change or activation. Recovery of an already armed timer
    // must still be allowed to catch up, subject to its original budget.
    pub fn validate_activation(&self) -> Result<(), String> {
        self.validate_timing()?;
        let now = now_ms();
        let mut errors = Vec::new();
        if let Some(reason) = self.limit_reason(now) {
            errors.push(reason);
        }
        if self.dispatch_at.is_some_and(|v| v <= now) {
            errors.push("dispatchAt has passed");
        }
        if !self
            .status_history
            .iter()
            .any(|h| h.to == TaskStatus::Running)
            && self.last_scheduled_at.is_none()
            && self
                .start_at
                .as_deref()
                .and_then(|v| chrono::DateTime::parse_from_rfc3339(v).ok())
                .is_some_and(|v| v.timestamp_millis() <= now)
        {
            errors.push("startAt has passed");
        }
        if let Some(deadline) = self.end_conditions.as_ref().and_then(|end| end.deadline) {
            let mut plan = self.clone();
            plan.status = TaskStatus::Running;
            plan.anchor_interval();
            if crate::task_scheduler::next_execution_at(&plan)?
                .is_none_or(|next| next.timestamp_millis() >= deadline)
            {
                errors.push("no opportunity before deadline");
            }
        }
        if !errors.is_empty() {
            return Err(format!("TASK_PLAN_EXPIRED: {}", errors.join(", ")));
        }
        Ok(())
    }

    pub fn anchor_interval(&mut self) {
        if self
            .automation
            .as_ref()
            .is_some_and(|a| a.first_after_interval)
            && self.start_at.is_none()
            && self.last_scheduled_at.is_none()
        {
            if let Some(interval) = self.interval_minutes {
                self.start_at = Some(
                    (chrono::Utc::now() + chrono::Duration::minutes(i64::from(interval)))
                        .to_rfc3339(),
                );
            }
        }
    }
}

impl TaskUpdateInput {
    pub fn is_plan_only(&self) -> bool {
        self.name.is_none()
            && self.executor.is_none()
            && self.description.is_none()
            && self.workspace_id.is_none()
            && self.workspace_path.is_none()
            && self.fixed_session.is_none()
            && self.run_mode.is_none()
            && self.preselected_session_id.is_none()
            && self.trigger.is_none()
            && !self.clear_trigger
            && self.runtime.is_none()
            && self.runtime_config.is_none()
            && !self.clear_runtime_override
            && self.provider_id.is_none()
            && !self.clear_provider_override
            && self.model.is_none()
            && self.mcp_enabled_servers.is_none()
            && !self.clear_mcp_override
            && self.permission_mode.is_none()
            && self.tags.is_none()
            && self.notification.is_none()
            && self.notification_patch.is_none()
            && self.prompt.is_none()
            && self.expected_prompt.is_none()
            && self.end_conditions.is_none()
    }

    pub fn validate_timing_patch(&self, old: &Task) -> Result<(), String> {
        let mode = self.execution_mode.unwrap_or(old.execution_mode);
        let cron = self
            .cron_expression
            .as_ref()
            .is_some_and(|v| !v.trim().is_empty());
        if (self.dispatch_at.is_some() && mode != TaskExecutionMode::Scheduled)
            || ((cron
                || self.interval_minutes.is_some()
                || self.start_at.as_ref().is_some_and(|s| !s.is_empty())
                || self.cron_timezone.as_ref().is_some_and(|s| !s.is_empty()))
                && mode != TaskExecutionMode::Recurring)
            || (cron && self.interval_minutes.is_some())
            || (self.interval_minutes.is_some()
                && self.cron_timezone.as_ref().is_some_and(|s| !s.is_empty()))
            || (self.end_conditions.is_some() && self.budget_patch.is_some())
        {
            return Err("TASK_SCHEDULE_INVALID: incompatible schedule or budget fields".into());
        }
        Ok(())
    }
}

/// Internal creation options. Never accept these
/// internal fields in a Task definition or via an interactive editor patch.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateOptions {
    /// Desktop-only, temporary attachment references. Never persist in Task metadata.
    #[serde(skip)]
    pub image_refs: Vec<String>,
    pub dry_run: bool,
    pub enable: bool,
    pub first_after_interval: bool,
    pub fixed_session: bool,
    pub quiet_follow_up: bool,
    pub creation: Option<Creation>,
}

impl CreateOptions {
    pub fn metadata(&self) -> Option<Automation> {
        (self.fixed_session || self.first_after_interval || self.creation.is_some()).then(|| {
            Automation {
                creation: self.creation.clone(),
                first_after_interval: self.first_after_interval,
                fixed_session: self.fixed_session,
                ..Default::default()
            }
        })
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TurnAction {
    pub after_minutes: Option<u32>,
    pub dispatch_at: Option<i64>,
    pub progress: Option<String>,
    pub exit_reason: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnRequest {
    pub queue_id: String,
    pub action: TurnAction,
    pub target_at: Option<i64>,
}

impl Task {
    pub fn pending_turn(&self) -> Option<&TurnRequest> {
        self.automation.as_ref()?.pending.as_ref()
    }

    fn request_turn(
        &mut self,
        queue_id: &str,
        action: TurnAction,
        now: i64,
    ) -> Result<bool, String> {
        if self.deleted
            || self.status != TaskStatus::Running
            || self.managed_kind.is_some()
            || self.dispatch_origin != super::TaskDispatchOrigin::Direct
        {
            return Err("TASK_TURN_INVALID: requires an active ordinary scheduled Task".into());
        }
        if let Some(previous) = self.pending_turn() {
            if previous.queue_id == queue_id && previous.action == action {
                return Ok(false);
            }
            return Err("TASK_TURN_CONFLICT: a different decision is already pending".into());
        }
        let end = self.end_conditions.as_ref();
        let target_at = if let Some(reason) = action.exit_reason.as_ref() {
            if reason.trim().is_empty()
                || !end.is_some_and(|e| e.ai_can_exit)
                || action.progress.is_some()
                || action.dispatch_at.is_some()
                || action.after_minutes.is_some()
            {
                return Err(
                    "TASK_EXIT_DENIED: exit requires explicit permission and a reason".into(),
                );
            }
            None
        } else {
            if self.execution_mode != TaskExecutionMode::Scheduled
                || self.effective_trigger().is_command()
            {
                return Err(
                    "RESCHEDULE_UNAVAILABLE: only a scheduled single AI run may reschedule".into(),
                );
            }
            let at = match (action.dispatch_at, action.after_minutes) {
                (Some(at), None) => at,
                (None, Some(n)) if n > 0 => now + i64::from(n) * 60000,
                _ => return Err("TASK_TIME_INVALID: choose --after or --at".into()),
            };
            if action
                .progress
                .as_ref()
                .is_some_and(|v| v.trim().is_empty() || v.chars().count() > 2000)
            {
                return Err("TASK_PROGRESS_INVALID: provide 1 to 2000 characters".into());
            }
            let end = end
                .filter(|e| e.deadline.is_some() || e.max_executions.is_some())
                .ok_or("RESCHEDULE_LIMIT_REQUIRED: set a finite limit at creation")?;
            if at <= now
                || chrono::DateTime::from_timestamp_millis(at).is_none()
                || end.deadline.is_some_and(|d| at >= d)
                || end
                    .max_executions
                    .is_some_and(|n| self.execution_count.saturating_add(1) >= n)
            {
                return Err("RESCHEDULE_LIMIT: target must be in the future and within the remaining budget".into());
            }
            Some(at)
        };
        self.automation.get_or_insert_with(Default::default).pending = Some(TurnRequest {
            queue_id: queue_id.to_owned(),
            action,
            target_at,
        });
        Ok(true)
    }

    pub(super) fn finish_decision(
        &mut self,
        success: bool,
        now: i64,
        terminal: &mut Option<super::TaskExecutionTerminalTransition>,
    ) {
        let Some(request) = self.automation.as_mut().and_then(|a| a.pending.take()) else {
            return;
        };
        let decision = if !success {
            "not_applied"
        } else if let Some(reason) = request.action.exit_reason {
            *terminal = Some(super::TaskExecutionTerminalTransition {
                status: TaskStatus::Done,
                message: reason,
                source: super::TransitionSource::EndCondition,
            });
            "exited"
        } else if let Some(at) = request.target_at {
            if self.limit_reason(now).is_some() {
                "limit_reached"
            } else if at <= now {
                *terminal = Some(super::TaskExecutionTerminalTransition {
                    status: TaskStatus::Blocked,
                    message: "Reschedule target passed before settlement. Set a new time.".into(),
                    source: super::TransitionSource::Scheduler,
                });
                "target_expired"
            } else {
                *terminal = None;
                self.dispatch_at = Some(at);
                self.automation
                    .get_or_insert_with(Default::default)
                    .progress = request.action.progress;
                "rescheduled"
            }
        } else {
            "not_applied"
        };
        self.automation
            .get_or_insert_with(Default::default)
            .last_decision = Some(decision.to_owned());
    }
}

impl super::TaskStore {
    pub(crate) async fn request_turn_with_control_held(
        &self,
        id: &str,
        queue: &str,
        action: TurnAction,
    ) -> Result<(Task, bool), String> {
        self.ensure_writable()?;
        let mut inner = self.inner.write().await;
        let mut next = inner.clone();
        let task = next.get_mut(id).ok_or("Task unavailable")?;
        let changed = task.request_turn(queue, action, now_ms())?;
        let result = task.clone();
        if changed {
            Self::persist_locked(&self.jsonl_path, &next)?;
            *inner = next;
            drop(inner);
            super::emit_task_event("task:updated", serde_json::json!({"taskId":id}));
        }
        Ok((result, changed))
    }
}
