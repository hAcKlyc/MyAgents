//! Apply the Agent's committed defaults to its current local IM Sessions.
use super::{
    agent_config, health, live_channel, model_commands, read_health, request_json,
    stored_peer_profile,
};
use crate::im::{
    agent_channel::{agent_channel_lifecycle_lock, primary_mutation_lock},
    config_store::{is_agent_workspace_archived_in, project_id_for_agent_in, read_current_projects_for_agent_projection},
    enqueue, primary_session,
    router::{canonical_agent_peer_key, peer_binding_keys},
    types::{AgentWorkspaceMode, ImActiveSession, ImHealthState, PeerSessionHistory},
};
use crate::sidecar::{acquire_session_lifecycle, release_session_sidecar, ManagedSidecarManager};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager};

const SYNC_PATH: &str = "/api/im/agent-default-sync";

#[derive(Debug, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
struct Target {
    /// Absent for a shared primary Session, which has one independent binding owner.
    channel: Option<String>,
    key: String,
    session: String,
    #[serde(default)]
    primary_bindings: Vec<(String, String)>,
}

impl Target {
    fn peer_scope(&self, agent: &str) -> Option<Value> {
        let channel_id = self.channel.as_deref()?;
        let keys = peer_binding_keys(Some(agent), &self.key);
        Some(json!({ "channelId": channel_id, "keys": keys }))
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SyncField {
    Runtime,
    Model,
    Effort,
    Mcp,
    Plugins,
    Official,
}

#[derive(Deserialize, Serialize)]
struct Plan {
    token: String,
    changes: bool,
    replace: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPreview {
    targets: Vec<(Target, Option<Plan>)>,
    unreadable_channels: usize,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncResult {
    total: usize,
    replacements: usize,
    channel_ids: BTreeSet<String>,
    includes_primary_session: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    preview: Option<SyncPreview>,
    saved: usize,
    deferred: usize,
    runtime_pending: usize,
    replaced: usize,
    failed: usize,
    unreadable_channels: usize,
}

impl SyncPreview {
    fn summarize(&self) -> SyncResult {
        let mut result = SyncResult {
            unreadable_channels: self.unreadable_channels,
            ..SyncResult::default()
        };
        for (target, plan) in &self.targets {
            result.total += 1;
            result.includes_primary_session |= target.channel.is_none();
            result.channel_ids.extend(
                target
                    .channel
                    .iter()
                    .chain(target.primary_bindings.iter().map(|(channel, _)| channel))
                    .cloned(),
            );
            match plan {
                Some(plan) if plan.replace => result.replacements += 1,
                None => result.failed += 1,
                _ => (),
            }
        }
        result
    }
}

/// Match Router startup: the canonical row takes precedence over a legacy alias.
fn canonical_routes<'a>(
    agent: &str,
    rows: &'a [ImActiveSession],
) -> BTreeMap<String, &'a ImActiveSession> {
    let mut routes = BTreeMap::new();
    for row in rows {
        let key = canonical_agent_peer_key(agent, &row.session_key).into_owned();
        if key == row.session_key || !routes.contains_key(&key) {
            routes.insert(key, row);
        }
    }
    routes
}

async fn targets(app: &AppHandle, agent_id: &str) -> Result<(Vec<Target>, usize), String> {
    let agent = agent_config(agent_id)?;
    let primary = agent.primary_session_id.as_deref().filter(|_| !agent.team_primary).and_then(|id| {
        primary_session::primary_im_bindings_for_session(id).map(|bindings| (id, bindings))
    });
    let agents = app.state::<crate::im::ManagedAgents>();
    let mut result = Vec::new();
    let mut unreadable_channels = 0;
    for channel in &agent.channels {
        let routes = match live_channel(&agents, agent_id, &channel.id).await {
            Some(live) => live.router.lock().await.active_sessions(),
            None => match read_health(agent_id, &channel.id) {
                Ok(state) => state.active_sessions,
                Err(error) => {
                    crate::ulog_warn!("[im] Cannot read stopped Channel for sync: {}", error);
                    unreadable_channels += 1;
                    continue;
                }
            },
        };
        for (key, route) in canonical_routes(agent_id, &routes) {
            if route.metadata_birth_pending
                || primary.as_ref().is_some_and(|(_, bindings)| {
                    bindings.iter().any(|binding| {
                        binding.channel_id == channel.id
                            && crate::im::router::canonical_agent_peer_key(
                                agent_id,
                                &binding.session_key,
                            ) == key.as_str()
                    })
                })
                || stored_peer_profile(agent_id, &channel.id, &key).is_some()
            {
                continue;
            }
            result.push(Target {
                channel: Some(channel.id.clone()),
                key,
                session: route.session_id.clone(),
                primary_bindings: Vec::new(),
            });
        }
    }
    if let Some((id, bindings)) = primary {
        if !bindings.is_empty() {
            result.push(Target {
                channel: None,
                key: String::new(),
                session: id.into(),
                primary_bindings: primary_session::settings_sync_binding_ids(bindings),
            });
        }
    }
    result.sort();
    Ok((result, unreadable_channels))
}

async fn plan_request(
    port: u16,
    agent: &str,
    target: &Target,
    fields: &[SyncField],
) -> Result<Plan, String> {
    let value = request_json(
        port,
        SYNC_PATH,
        Some(&json!({
            "agentId": agent, "sessionId": target.session, "fields": fields, "peer": target.peer_scope(agent),
        })),
    )
    .await?;
    serde_json::from_value(value).map_err(|e| e.to_string())
}

async fn apply_session(
    manager: &ManagedSidecarManager,
    agent: &str,
    target: &Target,
    fields: &[SyncField],
    plan: &Plan,
) -> Result<Value, String> {
    let body = json!({ "agentId": agent, "sessionId": target.session, "fields": fields, "expected": plan.token, "peer": target.peer_scope(agent) });
    let lifecycle = acquire_session_lifecycle(&[&target.session]).await;
    let dispatch = manager
        .lock()
        .map_err(|e| e.to_string())?
        .acquire_session_dispatch(&target.session)?;
    let response = if let Some(dispatch) = dispatch {
        drop(lifecycle);
        let url = dispatch.url_for_path(SYNC_PATH)?;
        super::request_url(url, Some(&body)).await?
    } else {
        // Keep a dormant Session dormant until its next actual owner starts it.
        // The lifecycle guard prevents a new Sidecar from reading stale metadata.
        request_json(
            model_commands::global_port(manager)?,
            SYNC_PATH,
            Some(&body),
        )
        .await?
    };
    if response.get("birth").is_some() != plan.replace {
        return Err("Session replacement plan changed".into());
    }
    Ok(response)
}

/// The common birth endpoint may fall back from a rejected profile or remove
/// retired IDs. This operation may only move a binding to the chosen config.
pub(crate) fn settings_sync_birth_matches(body: &Value, value: &Value) -> bool {
    let Some(profile) = body.get("peerProfile") else {
        return true;
    };
    if value["peerProfile"] != "applied" {
        return false;
    }
    let session = &value["session"];
    let set = |row: &Value, key: &str| -> std::collections::BTreeSet<String> {
        row[key]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect()
    };
    [
        "runtime",
        "runtimeSource",
        "model",
        "providerId",
        "providerExecutionIdentity",
        "reasoningEffort",
    ]
    .iter()
    .all(|key| {
        profile
            .get(*key)
            .is_none_or(|expected| session.get(*key) == Some(expected))
    }) && [
        "mcpEnabledServers",
        "enabledPluginIds",
        "enabledOfficialToolIds",
    ]
    .iter()
    .all(|key| set(profile, key) == set(session, key))
}

async fn birth(
    app: &AppHandle,
    manager: &ManagedSidecarManager,
    body: &Value,
) -> Result<String, String> {
    let client = crate::local_http::json_client(Duration::from_secs(60));
    let value = model_commands::create_birth_value(&client, manager, body).await?;
    let id = model_commands::birth_session_id(&value)?;
    if !settings_sync_birth_matches(body, &value) {
        let _ = crate::sidecar::session_lifecycle::cmd_delete_session_if_unowned(
            app.state(),
            app.state(),
            app.state(),
            id,
            Vec::new(),
        )
        .await;
        return Err("The selected settings are no longer valid".into());
    }
    Ok(id)
}

fn change_offline_binding(
    agent: &str,
    state: &mut ImHealthState,
    target: &Target,
    new_id: &str,
    workspace: String,
) -> Result<(), String> {
    let raw_key = canonical_routes(agent, &state.active_sessions)
        .get(&target.key)
        .filter(|row| row.session_id == target.session && !row.metadata_birth_pending)
        .ok_or("Conversation binding changed")?
        .session_key
        .clone();
    let row = state
        .active_sessions
        .iter_mut()
        .find(|row| row.session_key == raw_key && row.session_id == target.session)
        .ok_or("Conversation binding changed")?;
    let history = match state
        .peer_session_history
        .iter_mut()
        .find(|peer| peer.session_key == row.session_key)
    {
        Some(history) => history,
        None => {
            state
                .peer_session_history
                .push(PeerSessionHistory::from_active(row));
            state
                .peer_session_history
                .last_mut()
                .expect("just inserted peer history")
        }
    };
    for session in [&row.session_id, new_id] {
        if !history.session_ids.iter().any(|id| id == session) {
            history.session_ids.push(session.to_string());
        }
    }
    *row = ImActiveSession {
        session_id: new_id.into(),
        workspace_path: workspace,
        message_count: 0,
        metadata_birth_pending: false,
        metadata_indexed: true,
        ..row.clone()
    };
    Ok(())
}

async fn apply_target(
    app: &AppHandle,
    manager: &ManagedSidecarManager,
    agent: &str,
    target: &Target,
    fields: &[SyncField],
    plan: &Plan,
) -> Result<&'static str, String> {
    let Some(channel) = target.channel.as_deref() else {
        let response = {
            let _primary = primary_mutation_lock(agent).lock_owned().await;
            if agent_config(agent)?.primary_session_id.as_deref() != Some(&target.session)
                || primary_session::primary_im_bindings_for_session(&target.session).is_none_or(
                    |bindings| {
                        primary_session::settings_sync_binding_ids(bindings)
                            != target.primary_bindings
                    },
                )
            {
                return Err("Primary Session binding changed".into());
            }
            apply_session(manager, agent, target, fields, plan).await?
        };
        if let Some(selection) = response.get("birth") {
            primary_session::rotate_for_settings_sync(
                app,
                agent,
                &target.session,
                &target.primary_bindings,
                selection.clone(),
            )
            .await?;
            return Ok("replaced");
        }
        return Ok(apply_status(&response));
    };
    let agents = app.state::<crate::im::ManagedAgents>();
    let _channel = agent_channel_lifecycle_lock(agent, channel).lock_owned().await;
    if let Some(live) = live_channel(&agents, agent, channel).await {
        let _work = live.gate.try_enter().ok_or("Channel is stopping")?;
        let fence = live
            .locks
            .lock()
            .await
            .entry(target.key.clone())
            .or_default()
            .clone();
        let _fence = fence.lock_owned().await;
        if live
            .router
            .lock()
            .await
            .peer_session_snapshot(&target.key)
            .is_none_or(|row| row.session_id != target.session)
            || !follows_agent(agent, channel, &target.key)?
        {
            return Err("Conversation settings or binding changed".into());
        }
        let response = apply_session(manager, agent, target, fields, plan).await?;
        let Some(selection) = response.get("birth") else {
            return Ok(apply_status(&response));
        };
        let new_id = birth(app, manager, selection).await?;
        let owner = async {
            let _projection = live.health.lock_active_sessions_projection().await;
            let mut router = live.router.lock().await;
            let _target = acquire_session_lifecycle(&[&new_id]).await;
            if crate::session_metadata::persisted_session_workspace(&new_id).is_none() {
                return Err("New Session was not persisted".into());
            }
            if !follows_agent(agent, channel, &target.key)? {
                return Err("Conversation settings or binding changed".into());
            }
            let transition = router.stage_materialized_session_binding(&target.key, &new_id);
            if let Err(error) = live
                .health
                .persist_active_sessions_snapshot(router.active_sessions(), router.peer_history())
                .await
            {
                router.rollback_peer_binding_transition(&transition);
                return Err(error);
            }
            Ok(router.sidecar_owner(&target.key))
        }.await;
        let owner = finish_replacement(app, new_id, owner)?;
        enqueue::retire_im_consumer(&live.consumers, manager, &target.key).await;
        if let Err(error) = release_session_sidecar(manager, &target.session, &owner).await {
            crate::ulog_warn!(
                "[im] Sync replaced binding but could not release its old owner: {}",
                error
            );
        }
        return Ok("replaced");
    }
    if !follows_agent(agent, channel, &target.key)? {
        return Err("Conversation settings or lifecycle changed".into());
    }
    let mut state = read_health(agent, channel)?;
    if canonical_routes(agent, &state.active_sessions)
        .get(&target.key)
        .is_none_or(|row| row.session_id != target.session || row.metadata_birth_pending)
    {
        return Err("Conversation binding changed".into());
    }
    let response = apply_session(manager, agent, target, fields, plan).await?;
    let Some(selection) = response.get("birth") else {
        return Ok(apply_status(&response));
    };
    let new_id = birth(app, manager, selection).await?;
    let committed = async {
        let _target = acquire_session_lifecycle(&[&new_id]).await;
        if !follows_agent(agent, channel, &target.key)? {
            return Err("Conversation settings or binding changed".into());
        }
        let workspace = crate::session_metadata::persisted_session_workspace(&new_id)
            .ok_or("New Session was not persisted")?.agent_dir;
        change_offline_binding(agent, &mut state, target, &new_id, workspace)?;
        health::write_health_state(&health::agent_channel_health_path(agent, channel), &state)
    }.await;
    finish_replacement(app, new_id, committed)?;
    Ok("replaced")
}

fn finish_replacement<T>(app: &AppHandle, candidate: String, committed: Result<T, String>) -> Result<T, String> {
    if committed.is_err() {
        primary_session::discard_unadopted_session(app, candidate);
    }
    committed
}

fn follows_agent(agent_id: &str, channel_id: &str, key: &str) -> Result<bool, String> {
    let agent = primary_session::read_agent(agent_id)?;
    let projects = read_current_projects_for_agent_projection()?;
    if project_id_for_agent_in(&projects, agent_id).is_none() || is_agent_workspace_archived_in(&agent, &projects) {
        return Err("Agent workspace is unavailable or ambiguous".into());
    }
    let Some(channel) = agent.channels.iter().find(|row| row.id == channel_id) else { return Ok(false); };
    Ok(match primary_session::effective_mode_in(&projects, &agent) {
        AgentWorkspaceMode::PersonalProactive => !primary_session::has_binding(&agent, channel_id, key),
        AgentWorkspaceMode::TeamAi => !channel.peer_profiles.contains_key(key),
        AgentWorkspaceMode::Standard => true,
    })
}

fn apply_status(response: &Value) -> &'static str {
    match response["status"].as_str() {
        Some("deferred") => "deferred",
        Some("runtime-pending") => "runtime-pending",
        Some("saved") => "saved",
        _ => "failed",
    }
}

/// Execution only visits the bindings shown in this preview. Both the binding
/// and Session plan are checked again at their respective write boundaries.
#[tauri::command]
pub async fn cmd_sync_agent_im_defaults(
    app: AppHandle,
    agent_id: String,
    fields: Vec<SyncField>,
    preview: Option<SyncPreview>,
    allow_replacement: bool,
) -> Result<SyncResult, String> {
    let manager = app.state::<ManagedSidecarManager>();
    let apply = preview.is_some();
    let preview = match preview {
        Some(preview) => preview,
        None => {
            let port = model_commands::global_port(&manager)?;
            let (current_targets, unreadable_channels) = targets(&app, &agent_id).await?;
            let mut planned = Vec::new();
            for target in current_targets {
                match plan_request(port, &agent_id, &target, &fields).await {
                    Ok(plan) if plan.changes => planned.push((target, Some(plan))),
                    Ok(_) => (),
                    Err(error) => {
                        crate::ulog_warn!("[im] Could not plan Agent settings sync: {}", error);
                        planned.push((target, None));
                    }
                }
            }
            SyncPreview {
                targets: planned,
                unreadable_channels,
            }
        }
    };
    let mut result = preview.summarize();
    if !apply || (result.replacements > 0 && !allow_replacement) {
        result.preview = Some(preview);
        return Ok(result);
    }
    for (target, plan) in preview.targets {
        let Some(plan) = plan else {
            continue;
        };
        match apply_target(&app, &manager, &agent_id, &target, &fields, &plan).await {
            Ok("deferred") => result.deferred += 1,
            Ok("runtime-pending") => result.runtime_pending += 1,
            Ok("replaced") => result.replaced += 1,
            Ok("failed") => result.failed += 1,
            Ok(_) => result.saved += 1,
            Err(error) => {
                crate::ulog_warn!(
                    "[im] Agent settings sync failed for current binding: {}",
                    error
                );
                result.failed += 1;
            }
        }
    }
    let _ = app.emit("agent:status-changed", json!({"agentId": agent_id}));
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::im::types::ImSourceType;

    #[test]
    fn preview_summarizes_distinct_channels_for_shared_and_ordinary_sessions() {
        let primary = Target {
            channel: None,
            key: String::new(),
            session: "primary".into(),
            primary_bindings: vec![
                ("weixin".into(), "private".into()),
                ("wecom".into(), "private".into()),
            ],
        };
        let ordinary = Target {
            channel: Some("wecom".into()),
            key: "group".into(),
            session: "ordinary".into(),
            primary_bindings: Vec::new(),
        };
        let preview = SyncPreview {
            targets: vec![
                (
                    primary,
                    Some(Plan {
                        token: "token".into(),
                        changes: true,
                        replace: true,
                    }),
                ),
                (ordinary, None),
            ],
            unreadable_channels: 0,
        };
        let result = serde_json::to_value(preview.summarize()).unwrap();
        assert_eq!(result["channelIds"], json!(["wecom", "weixin"]));
        assert_eq!(result["total"], 2);
        assert_eq!(result["includesPrimarySession"], true);
        assert_eq!(result["replacements"], 1);
        assert_eq!(result["failed"], 1);
    }

    #[test]
    fn a_birth_that_loses_selected_tools_does_not_authorize_rebinding() {
        let profile = json!({ "peerProfile": { "runtime": "builtin", "model": "new", "mcpEnabledServers": ["retired"] } });
        assert!(!settings_sync_birth_matches(&profile, &json!({
            "peerProfile": "applied", "session": { "runtime": "builtin", "model": "new", "mcpEnabledServers": [] }
        })));
        assert!(settings_sync_birth_matches(&profile, &json!({
            "peerProfile": "applied", "session": { "runtime": "builtin", "model": "new", "mcpEnabledServers": ["retired"] }
        })));
    }

    #[test]
    fn offline_replacement_keeps_history_and_leaves_unrelated_routes_alone() {
        let mut state = ImHealthState::default();
        let row = ImActiveSession {
            session_key: "agent:agent:feishu:group:one".into(),
            session_id: "old".into(),
            source_type: ImSourceType::Group,
            source_id: Some("one".into()),
            source_display_name: None,
            last_sender_name: None,
            workspace_path: "/workspace".into(),
            message_count: 3,
            metadata_birth_pending: false,
            metadata_indexed: true,
            last_active: String::new(),
        };
        state.active_sessions = vec![
            row.clone(),
            ImActiveSession {
                session_key: "agent:agent:feishu:group:elsewhere".into(),
                session_id: "unrelated".into(),
                ..row.clone()
            },
            ImActiveSession {
                session_key: "im:feishu:group:one".into(),
                session_id: "legacy-alias".into(),
                ..row
            },
        ];
        let target = Target {
            channel: Some("stopped".into()),
            key: "agent:agent:feishu:group:one".into(),
            session: "old".into(),
            primary_bindings: Vec::new(),
        };
        assert_eq!(canonical_routes("agent", &state.active_sessions).len(), 2);
        change_offline_binding("agent", &mut state, &target, "new", "/workspace".into()).unwrap();
        assert_eq!(state.active_sessions[0].session_id, "new");
        assert_eq!(state.active_sessions[1].session_id, "unrelated");
        assert_eq!(state.active_sessions[2].session_id, "legacy-alias");
        assert_eq!(state.peer_session_history[0].session_ids, ["old", "new"]);
        // Replaying a confirmation for the old route cannot overwrite the new one.
        assert!(change_offline_binding(
            "agent",
            &mut state,
            &target,
            "duplicate",
            "/workspace".into()
        )
        .is_err());
        assert_eq!(state.active_sessions[0].session_id, "new");
    }
}
