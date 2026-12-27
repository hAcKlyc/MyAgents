use super::*;
use crate::task::notification::{ConversationRef, CreationContext, DeliveryState};
use serde_json::{json, Value};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SourceContext {
    sidecar_id: String,
    #[serde(default)]
    direct_primary: bool,
    queue_id: String,
    task_id: Option<String>,
    history_scope: Option<String>,
    conversation: Option<ConversationRef>,
}

fn scope_denied() -> String {
    task::TaskOpError::scope_denied().into()
}

// Match intersectHistoryScopes in src/server/session-history.ts. An invalid
// grant would become "deny" the next time a task uses it.
fn task_source_scope(scope: Option<String>) -> Result<String, String> {
    scope
        .filter(|value| {
            if value == "personal" {
                return true;
            }
            let mut parts = value.split(':');
            match parts.next() {
                Some("peer" | "team") => {}
                Some("bound") if parts.next().is_some_and(|id| !id.is_empty()) => {}
                _ => return false,
            }
            parts.next().is_some_and(|hash| {
                hash.len() == 64 && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            }) && parts.next().is_none()
        })
        .ok_or_else(scope_denied)
}

pub(super) async fn creation_context(
    headers: &HeaderMap,
    context: Option<SourceContext>,
) -> Result<CreationContext, String> {
    let Some(context) = context else {
        return Ok(CreationContext::default());
    };
    // Only a context-free caller gets the desktop default. A Session must
    // have a usable delegation before a Task or a legacy Cron can be saved.
    let history_scope = task_source_scope(context.history_scope)?;
    if context.queue_id.is_empty() {
        return Err(scope_denied());
    }
    let source =
        channel_messaging::caller(headers, &context.sidecar_id).map_err(|_| scope_denied())?;
    let scope = im::channel_messaging::resolve_scope(
        get_agents(),
        get_im_bots(),
        &source.product_session_id,
        &source.workspace_path,
        im::channel_messaging::ScopeRequest::TurnContext(None),
    )
    .await
    .map_err(|_| scope_denied())?;
    let allowed_channels: Vec<_> = scope.channels.iter().map(|c| c.id.clone()).collect();
    if context
        .conversation
        .as_ref()
        .is_some_and(|c| !allowed_channels.contains(&c.channel_id))
    {
        return Err(scope_denied());
    }
    let (parent_policy, parent_workspace_id) = match context.task_id {
        Some(task_id) => {
            let (workspace, policy) = crate::task_scheduler::get_task_scheduler()
                .notification_policy_for_execution(
                    &task_id,
                    &context.queue_id,
                    &source.product_session_id,
                )
                .await
                .map_err(|_| scope_denied())?;
            (Some(policy), Some(workspace))
        }
        None => (None, None),
    };
    let direct_team_primary = scope.primary_agent_id.filter(|agent|
        scope.team_primary && context.direct_primary && context.conversation.is_none()
            && parent_policy.is_none() && history_scope == im::primary_session::team_scope(agent));
    Ok(CreationContext {
        direct_team_primary,
        history_scope: Some(history_scope),
        conversation: context.conversation,
        parent_policy,
        allowed_channels: Some(allowed_channels),
        parent_workspace_id,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Receipt {
    sidecar_id: String,
    task_id: String,
    delivery_id: String,
    attempt_id: String,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    outcome: Option<String>,
    #[serde(default)]
    include_binding_evidence: bool,
}

async fn checked_record(
    headers: &HeaderMap,
    request: &Receipt,
) -> Result<(crate::task::notification::NotificationDelivery, String), String> {
    let source = channel_messaging::caller(headers, &request.sidecar_id)?;
    let task = task::get_task_store()
        .ok_or("Task store unavailable")?
        .get(&request.task_id)
        .await
        .ok_or("Task not found")?;
    if task.deleted {
        return Err("Task was deleted".into());
    }
    let scope = task.history_scope.unwrap_or_else(|| "deny".into());
    task.notification_deliveries
        .into_iter()
        .find(|d| {
            d.id == request.delivery_id
                && d.attempt_id.as_deref() == Some(&request.attempt_id)
                && d.target_session_id.as_deref() == Some(&source.product_session_id)
                && d.state == DeliveryState::Preparing
        })
        .map(|delivery| (delivery, scope))
        .ok_or_else(|| "Notification attempt is no longer current".into())
}

pub(super) async fn authorize(headers: HeaderMap, Json(request): Json<Receipt>) -> Json<Value> {
    let result = async {
        let (d,scope) = checked_record(&headers, &request).await?;
        if let Some(project_id) = d.primary_workspace_id.as_deref() {
            let evidence = request.include_binding_evidence.then(||
                super::binding_evidence::observe(d.agent_id.as_deref(), None, false)).transpose()?;
            let agent = im::primary_session::primary_agent_for_project(project_id)
                .filter(|agent| Some(&agent.id) == d.agent_id.as_ref() && d.policy.matches_primary(agent));
            return Ok(match agent {
                None => json!({"ok":true,"accepted":false,"code":"failed","error":task::notification::PRIMARY_UNAVAILABLE}),
                Some(agent) if agent.primary_session_id != d.target_session_id => json!({"ok":true,"accepted":false,"code":"binding_changed","error":"Primary chat changed before dispatch"}),
                Some(_) => json!({"ok":true,"accepted":true,"bindingEvidence":evidence,"historyScope":scope}),
            });
        }
        let address = d.target.ok_or("Notification target missing")?;
        let evidence = request.include_binding_evidence.then(|| {
            let state = d.agent_id.as_deref().map_or_else(
                || im::health::bot_health_path(&address.channel_id),
                |agent| im::health::agent_channel_health_path(agent, &address.channel_id),
            );
            let keys = im::router::peer_binding_keys(d.agent_id.as_deref(), &address.session_key);
            let keys: Vec<_> = keys.iter().map(String::as_str).collect();
            super::binding_evidence::observe(d.agent_id.as_deref(), Some(&super::binding_evidence::PeerEvidence {
                state, channel_id: &address.channel_id, keys: &keys,
            }), false)
        }).transpose()?;
        let channel = im::task_notification::channel(&address.channel_id)?;
        if channel.agent_id != d.agent_id { return Err("Notification Channel ownership changed".into()); }
        let owner = match im::channel_handoff::channel_owner(get_agents(), get_im_bots(), &address.channel_id).await {
            Ok(owner) => owner,
            Err(error) => return Ok(json!({"ok":true,"accepted":false,"code":"offline","error":error})),
        };
        if owner.current_notification_peer(&address.session_key).await?.is_none_or(|p| Some(p.session_id) != d.target_session_id) {
            return Ok(json!({"ok":true,"accepted":false,"code":"binding_changed","error":"Notification binding changed before dispatch"}));
        }
        Ok::<_, String>(json!({"ok":true,"accepted":true,"bindingEvidence":evidence,"historyScope":scope}))
    }.await;
    Json(result.unwrap_or_else(|error| json!({"ok":false,"accepted":false,"error":error})))
}

pub(super) async fn terminal(headers: HeaderMap, Json(request): Json<Receipt>) -> Json<Value> {
    let result = async {
        let source = channel_messaging::caller(&headers, &request.sidecar_id)?;
        let store = task::get_task_store().ok_or("Task store unavailable")?;
        store
            .settle_notification_preparation(
                &request.task_id,
                &request.delivery_id,
                &request.attempt_id,
                &source.product_session_id,
                task::notification::PreparationReceipt {
                    outcome: request.outcome.as_deref(),
                    text: request.text.as_deref(),
                    error: request.error.as_deref(),
                },
            )
            .await?;
        Ok::<_, String>(json!({"ok":true}))
    }
    .await;
    Json(result.unwrap_or_else(|error| json!({"ok":false,"error":error})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Operation {
    task_id: String,
    delivery_id: String,
    action: String,
}
pub(super) async fn operate(Json(request): Json<Operation>) -> Json<Value> {
    let result = async {
        crate::task_application::TaskApplication::from_globals()
            .map_err(|e| e.to_string())?
            .operate_notification(&request.task_id, &request.delivery_id, &request.action)
            .await
            .map_err(|e| e.to_string())
    }
    .await;
    Json(match result {
        Ok(delivery) => json!({"ok":true,"delivery":delivery}),
        Err(error) => json!({"ok":false,"error":error}),
    })
}

/// Validate only an explicit changed target at the authenticated management
/// boundary. GUI/global callers retain the existing all-workspaces scope.
pub(super) async fn validate_update(
    headers: &HeaderMap,
    context: Option<SourceContext>,
    input: &mut task::TaskUpdateInput,
) -> Result<(), String> {
    let context = creation_context(headers, context).await?;
    let Some(store) = task::get_task_store() else {
        return Err("Task store unavailable".into());
    };
    if let Some(scope) = context.history_scope.as_deref() {
        let task = store.get(&input.id).await.ok_or_else(scope_denied)?;
        if !task.visible_in_scope(Some(scope)) {
            return Err(scope_denied());
        }
    }
    task::notification::resolve_update_current(input, &context)?;
    if input.notification.is_none()
        && input
            .notification_patch
            .as_ref()
            .is_none_or(|patch| patch.is_empty())
    {
        return Ok(());
    }
    let current = store.get(&input.id).await.ok_or("Task not found")?;
    let candidate = if let Some(config) = input.notification.clone() {
        task::notification::normalize_replacement(config, current.notification.as_ref())?
    } else {
        input
            .notification_patch
            .clone()
            .unwrap()
            .apply(current.notification.clone())?
    };
    if candidate.im
        != current
            .notification
            .as_ref()
            .and_then(|config| config.im.clone())
    {
        im::task_notification::validate_target(
            candidate.im.as_ref().unwrap_or(&Default::default()),
            context.allowed_channels.as_deref(),
            get_agents(),
            get_im_bots(),
        )
        .await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn session_task_creation_rejects_deny_or_missing_scope_before_using_host_services() {
        let hash = "a".repeat(64);
        for scope in [
            "personal".to_owned(),
            format!("peer:{hash}"),
            format!("team:{hash}"),
            format!("bound:session:{hash}"),
        ] {
            assert_eq!(task_source_scope(Some(scope.clone())).unwrap(), scope);
        }
        for scope in [
            None,
            Some("deny"),
            Some(""),
            Some("peer:"),
            Some("bound:session:bad"),
            Some(&format!("bound::{hash}")),
            Some(&format!("peer:{hash}:extra")),
        ] {
            let error = task_source_scope(scope.map(str::to_owned)).unwrap_err();
            let Json(response) = task_validation_error_response(error);
            assert_eq!(response["code"], "TASK_SCOPE_DENIED");
        }
        let desktop = creation_context(&HeaderMap::new(), None).await.unwrap();
        assert!(desktop.history_scope.is_none());
    }
}
