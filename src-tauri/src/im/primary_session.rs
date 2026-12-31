//! The configured primary id is committed after Product Session publication.
//! Channel routers project that id and continue to own their individual peers.

use super::{
    agent_channel::{lock_agent_channel_lifecycles, primary_mutation_lock},
    config_store::{agent_id_for_project_in, agent_is_team_ai, agent_is_team_ai_in, is_agent_workspace_archived_in,
        project_id_for_agent, project_id_for_agent_in, read_agent_channel_ids_from_disk, read_current_projects_for_agent_projection,
        PartialProjectEntry},
    enqueue::retire_primary_consumer,
    health::agent_channel_health_path,
    model_commands::{birth_session_id, create_birth_value},
    router::{canonical_agent_peer_key, merge_peer_history, SessionRouter},
    state::{ImConsumers, PeerLocks},
    types::{
        plan_legacy_primary_im_migration, resolve_agent_workspace_mode, AgentConfigRust,
        AgentWorkspaceMode, ImActiveSession, ImSourceType, PeerSessionHistory, PrimaryImAutoBindState, PrimaryImBinding,
        RuntimePreferenceRust,
    },
    HealthManager, ManagedAgents,
};
use crate::{
    config_io::{read_config_json, with_config_lock},
    session_metadata::{current_project_workspace, persisted_session_workspace},
    sidecar::{session_lifecycle::acquire_session_lifecycle, ManagedSidecarManager},
    ulog_warn,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Arc, time::Duration};
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tokio::sync::Mutex;

fn config_path() -> Result<PathBuf, String> {
    crate::app_dirs::myagents_data_dir()
        .map(|dir| dir.join("config.json"))
        .ok_or_else(|| "Agent configuration is unavailable".to_string())
}

pub(crate) fn effective_mode(agent_id: &str, enabled: bool) -> AgentWorkspaceMode {
    resolve_agent_workspace_mode(agent_is_team_ai(agent_id).then_some("team-ai"), enabled)
}

pub(super) fn effective_mode_in(projects: &[PartialProjectEntry], agent: &AgentConfigRust) -> AgentWorkspaceMode {
    resolve_agent_workspace_mode(agent_is_team_ai_in(projects, &agent.id).then_some("team-ai"), agent.enabled)
}

pub(super) fn read_agent(agent_id: &str) -> Result<AgentConfigRust, String> {
    let config = read_config_json(&config_path()?)?;
    let agent = config["agents"]
        .as_array()
        .and_then(|agents| agents.iter().find(|a| a["id"] == agent_id))
        .ok_or("Agent configuration is unavailable")?;
    serde_json::from_value(agent.clone()).map_err(|error| error.to_string())
}

fn update_agent(
    agent_id: &str,
    update: impl FnOnce(&mut Value) -> Result<(), String>,
) -> Result<(), String> {
    with_config_lock(&config_path()?, true, |config| {
        let agent = config["agents"]
            .as_array_mut()
            .and_then(|agents| agents.iter_mut().find(|a| a["id"] == agent_id))
            .ok_or("Agent configuration is unavailable")?;
        update(agent)
    })
    .map(|_| ())
}

fn configured_primary_row(session_id: &str) -> Option<Value> {
    let config = read_config_json(&config_path().ok()?).ok()?;
    config["agents"].as_array()?.iter()
        .find(|agent| agent["primarySessionId"] == session_id)
        .cloned()
}

/// The committed pointer protects history through mode exit. Routing stops
/// following it earlier, until the retained ordinary peer is projected.
pub(crate) fn has_committed_primary_pointer(session_id: &str) -> bool {
    configured_primary_row(session_id)
        .and_then(|row| row["id"].as_str().and_then(project_id_for_agent))
        .is_some()
}

pub(super) fn primary_config(session_id: &str) -> Option<AgentConfigRust> {
    let mut agent: AgentConfigRust = serde_json::from_value(configured_primary_row(session_id)?).ok()?;
    if !agent.primary_matches(effective_mode(&agent.id, agent.enabled))
        || project_id_for_agent(&agent.id).is_none()
    {
        return None;
    }
    if agent.team_primary {
        agent.primary_session_im_bindings = None;
    } else if let Some(bindings) = &mut agent.primary_session_im_bindings {
        normalize_binding_keys(&agent.id, bindings);
    }
    Some(agent)
}

fn normalize_binding_keys(agent_id: &str, bindings: &mut Vec<PrimaryImBinding>) {
    let mut seen = std::collections::HashSet::new();
    bindings.retain_mut(|binding| {
        binding.session_key = canonical_agent_peer_key(agent_id, &binding.session_key).into_owned();
        seen.insert((binding.channel_id.clone(), binding.session_key.clone()))
    });
}

pub(crate) fn primary_agent_for_session(session_id: &str) -> Option<String> {
    primary_config(session_id).map(|agent| agent.id)
}

pub(super) fn primary_heartbeat_agent(agent_id: &str) -> Option<AgentConfigRust> {
    let projects = read_current_projects_for_agent_projection().ok()?;
    let (_, agent) = current_primary_agent(agent_id, &projects)?;
    (agent.heartbeat_for(effective_mode_in(&projects, &agent)).enabled
        && super::config_store::has_visible_heartbeat_project(&projects, agent_id))
        .then_some(agent)
}

pub(crate) fn allows_primary_heartbeat(agent_id: &str, session_id: &str) -> bool {
    primary_heartbeat_agent(agent_id)
        .is_some_and(|agent| agent.primary_session_id.as_deref() == Some(session_id))
}

/// Some(empty) is the desktop-only primary, independently of Channel availability.
pub(crate) fn primary_im_bindings_for_session(session_id: &str) -> Option<Vec<PrimaryImBinding>> {
    primary_config(session_id).map(|agent| agent.primary_session_im_bindings.unwrap_or_default())
}

pub(super) fn is_primary_im_binding(agent_id: &str, channel_id: &str, session_key: &str) -> bool {
    read_agent(agent_id).is_ok_and(|agent| {
        effective_mode(agent_id, agent.enabled) == AgentWorkspaceMode::PersonalProactive
            && has_binding(&agent, channel_id, session_key)
    })
}

/// A bound peer without a published primary has no Session model snapshot yet.
pub(crate) fn primary_peer_session(
    agent_id: &str,
    channel_id: &str,
    session_key: &str,
) -> Option<Option<String>> {
    require_personal(agent_id)
        .ok()
        .filter(|agent| has_binding(agent, channel_id, session_key))
        .map(|agent| agent.primary_session_id)
}

pub(super) fn has_binding(agent: &AgentConfigRust, channel_id: &str, session_key: &str) -> bool {
    let session_key = canonical_agent_peer_key(&agent.id, session_key);
    agent
        .primary_session_im_bindings
        .as_deref()
        .unwrap_or_default()
        .iter()
        .any(|binding| binding.channel_id == channel_id && canonical_agent_peer_key(&agent.id, &binding.session_key) == session_key)
}

fn change_event<R: Runtime>(app: &AppHandle<R>, agent_id: &str) {
    let _ = app.emit("agent:config-changed", json!({ "agentId": agent_id }));
}

#[derive(Clone)]
struct LiveChannel {
    router: Arc<Mutex<SessionRouter>>,
    health: Arc<HealthManager>,
    peers: PeerLocks,
    consumers: ImConsumers,
}

async fn live_channel(
    agents: &ManagedAgents,
    agent_id: &str,
    channel_id: &str,
) -> Option<LiveChannel> {
    let guard = agents.lock().await;
    let bot = &guard.get(agent_id)?.channels.get(channel_id)?.bot_instance;
    Some(LiveChannel {
        router: bot.router.clone(),
        health: bot.health.clone(),
        peers: bot.peer_locks.clone(),
        consumers: bot.im_consumers.clone(),
    })
}

impl LiveChannel {
    async fn lock_peer(&self, key: &str) -> tokio::sync::OwnedMutexGuard<()> {
        let lock = self
            .peers
            .lock()
            .await
            .entry(key.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone();
        lock.lock_owned().await
    }
}

/// A Channel startup or admitted message can reproject from disk on demand.
/// Call under the peer fence, in projection -> Router order.
pub(super) async fn project_bound_peer(
    router: &Arc<Mutex<SessionRouter>>,
    health: &HealthManager,
    consumers: &ImConsumers,
    manager: &ManagedSidecarManager,
    channel_id: &str,
    session_key: &str,
    target: &str,
) -> Result<(), String> {
    let projection = health.lock_active_sessions_projection().await;
    let (transition, sessions, history) = {
        let mut router = router.lock().await;
        if router.get_peer_session(session_key).is_some_and(|peer| peer.session_id == target) {
            return Ok(());
        }
        let transition = router.stage_primary_session_binding(session_key, target, None);
        (transition, router.active_sessions(), router.peer_history())
    };
    if let Err(error) = health.persist_active_sessions_snapshot(sessions, history).await {
        router.lock().await.rollback_peer_binding_transition(&transition);
        return Err(error);
    }
    drop(projection);
    if let Some(old) = transition.old_session_id() {
        retire_primary_consumer(consumers, manager, channel_id, session_key, old).await;
    }
    Ok(())
}
async fn sync_live_bindings<R: Runtime>(
    app: &AppHandle<R>,
    agent_id: &str,
    bindings: &[PrimaryImBinding],
    target: &str,
) {
    let (agents, manager) = (
        app.state::<ManagedAgents>(),
        app.state::<ManagedSidecarManager>(),
    );
    let mut bindings: Vec<_> = bindings.iter().collect();
    bindings.sort_by_key(|binding| (&binding.channel_id, &binding.session_key));
    for binding in bindings {
        let key = canonical_agent_peer_key(agent_id, &binding.session_key);
        if let Some(channel) = live_channel(&agents, agent_id, &binding.channel_id).await {
            let _peer = channel.lock_peer(&key).await;
            if primary_peer_session(agent_id, &binding.channel_id, &key).flatten().as_deref() != Some(target) {
                continue;
            }
            if let Err(error) = project_bound_peer(
                &channel.router,
                &channel.health,
                &channel.consumers,
                &manager,
                &binding.channel_id,
                &key,
                target,
            )
            .await {
                ulog_warn!("[primary-session] Channel {} projection failed: {}", binding.channel_id, error);
            }
        }
    }
}

pub(super) async fn sync_current_live_bindings<R: Runtime>(app: &AppHandle<R>, agent_id: &str, target: &str) {
    if let Ok(agent) = require_personal(agent_id) {
        let bindings = agent.primary_session_im_bindings.as_deref().unwrap_or_default();
        sync_live_bindings(app, agent_id, bindings, target).await;
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrimarySessionChange {
    pub session_id: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrimaryRuntimeSelection {
    runtime: String,
    runtime_source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    provider_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
}

enum PrimarySource<'a> {
    Desktop,
    Channel,
    PeerModel { agent_effort: Option<&'a str> },
}

async fn change_primary<R: Runtime>(
    app: &AppHandle<R>,
    agent: AgentConfigRust,
    selection: Option<Value>,
    source: PrimarySource<'_>,
    first_private: Option<PrimaryImBinding>,
) -> Result<PrimarySessionChange, String> {
    let manager = app.state::<ManagedSidecarManager>();
    let mode = effective_mode(&agent.id, agent.enabled);
    let team = mode == AgentWorkspaceMode::TeamAi;
    let channel_birth = !matches!(source, PrimarySource::Desktop);
    let update_runtime = match source {
        PrimarySource::Desktop => selection.is_some() && !team,
        PrimarySource::Channel => false,
        PrimarySource::PeerModel { .. } => true,
    };
    if !agent.primary_matches(mode) || (team && (channel_birth || first_private.is_some())) {
        return Err("stale_primary".into());
    }
    let previous = agent.primary_session_id.as_deref();
    let mut bindings = agent
        .primary_session_im_bindings
        .clone()
        .unwrap_or_default();
    if let Some(binding) = first_private.as_ref() {
        bindings.push(binding.clone());
    }
    let project_id = project_id_for_agent(&agent.id).ok_or("Agent workspace is unavailable")?;
    let workspace =
        current_project_workspace(&project_id)?.ok_or("Agent workspace is unavailable")?;
    let mut birth = selection.clone().unwrap_or_else(|| json!({}));
    birth["agentDir"] = json!(workspace.agent_dir);
    birth["projectId"] = json!(project_id);
    birth["origin"] = if channel_birth {
        json!({ "kind": "agent-channel", "surface": "channel_message" })
    } else {
        json!({ "kind": "desktop", "surface": "unknown" })
    };
    if channel_birth {
        birth["seedMaxPermission"] = json!(true);
    }
    if team {
        birth["historyScope"] = json!(team_scope(&agent.id));
    }
    if update_runtime || (team && selection.is_some()) {
        birth["validateRuntimeSelection"] = Value::Bool(true);
    }
    let client = crate::local_http::json_client(Duration::from_secs(30));
    let published = create_birth_value(&client, &manager, &birth).await?;
    let target = birth_session_id(&published)?;
    let snapshot = &published["session"];
    let runtime_matches = selection.as_ref().is_none_or(|selection| {
        ["runtime", "runtimeSource"]
            .into_iter()
            .all(|key| !selection[key].is_string() || snapshot[key] == selection[key])
    });
    let commit = {
        // A deletion cannot slip between validating the newly published row and
        // committing its new primary role. No Channel or peer lock is held here.
        let _lifecycle = acquire_session_lifecycle(&[&target]).await;
        if !super::team_ai::sync_defaults::settings_sync_birth_matches(&birth, &published) {
            Err("The selected Session configuration is no longer available".to_string())
        } else if team && crate::session_metadata::persisted_history_scope(&target) != Some(team_scope(&agent.id)) {
            Err("Team primary Session was published without its history scope".into())
        } else if !runtime_matches {
            Err("The selected Runtime is unavailable for this workspace".to_string())
        } else if persisted_session_workspace(&target)
            .and_then(|row| row.project_id)
            .as_deref()
            != Some(&project_id)
        {
            Err("Primary Session was not published for this workspace".to_string())
        } else {
            update_agent(&agent.id, |current| {
                if effective_mode(&agent.id, current["enabled"] == true) != mode
                    || project_id_for_agent(&agent.id).as_ref() != Some(&project_id)
                {
                    return Err("not_personal_proactive".into());
                }
                if current["primarySessionId"].as_str() != previous {
                    return Err("stale_primary".into());
                }
                current["primarySessionId"] = json!(target);
                current["teamPrimary"] = json!(team);
                if first_private.is_some() {
                    commit_first_binding(current, &bindings)?;
                }
                if update_runtime {
                    set_runtime_default(current, snapshot, &source)?;
                }
                Ok(())
            })
        }
    };
    if let Err(error) = commit {
        // The target was published by this call and no product intent references it.
        // Recheck config before cleanup because rename can succeed before an fsync error.
        discard_unadopted_session(app, target);
        return Err(error);
    }
    if let Some(old) = previous.filter(|_| channel_birth) {
        if let Err(error) = crate::sidecar::start_headless_background_completion(app, &manager, old)
        {
            ulog_warn!(
                "[primary-session] Old Session background handoff failed: {}",
                error
            );
        }
    }
    change_event(app, &agent.id);
    Ok(PrimarySessionChange {
        session_id: target,
    })
}

pub(super) fn discard_unadopted_session<R: Runtime>(app: &AppHandle<R>, target: String) {
    if has_committed_primary_pointer(&target) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = crate::sidecar::session_lifecycle::cmd_delete_session_if_unowned(
            app.state(), app.state(), app.state(), target, Vec::new(),
        ).await;
    });
}

fn set_runtime_default(
    agent: &mut Value,
    snapshot: &Value,
    source: &PrimarySource<'_>,
) -> Result<(), String> {
    let binding: RuntimePreferenceRust = serde_json::from_value(snapshot["runtimeBinding"].clone())
        .map_err(|_| "The published Session has no valid Runtime binding")?;
    let previous =
        serde_json::from_value::<RuntimePreferenceRust>(agent["runtimePreference"].clone()).ok();
    let mut config = agent["runtimeConfig"]
        .as_object()
        .cloned()
        .unwrap_or_default();
    if previous.as_ref() != Some(&binding) {
        super::types::clear_runtime_specific_config(&mut config);
    }
    agent["runtimePreference"] = json!(binding);
    agent["runtime"] = snapshot["runtime"].clone();
    if binding.family == "integrated" {
        if agent["providerId"] != snapshot["providerId"] {
            agent["providerEnvJson"] = Value::Null;
        }
        agent["providerId"] = snapshot["providerId"].clone();
        agent["model"] = snapshot["model"].clone();
        // Only a private /model plan validates the Agent's own effort. A
        // desktop selection can carry a session-specific value instead.
        if let PrimarySource::PeerModel { agent_effort: Some(observed) } = source {
            if snapshot["runtime"] == "dsh"
                && snapshot["reasoningEffort"] == "default"
                && agent["reasoningEffort"].as_str() == Some(*observed)
            {
                agent["reasoningEffort"] = json!("default");
            }
        }
    } else {
        if agent["providerId"] == "codex-sub" {
            agent["providerId"] = Value::Null;
            agent["providerEnvJson"] = Value::Null;
            agent["model"] = Value::Null;
        }
        for (key, value) in [
            ("source", &snapshot["runtimeSource"]),
            ("model", &snapshot["model"]),
            ("reasoningEffort", &snapshot["reasoningEffort"]),
        ] {
            if !value.is_null() {
                config.insert(key.to_string(), value.clone());
            }
        }
    }
    agent["runtimeConfig"] = if config.is_empty() {
        Value::Null
    } else {
        Value::Object(config)
    };
    Ok(())
}

pub(crate) fn team_scope(agent_id: &str) -> String {
    use sha2::{Digest, Sha256};
    format!("team:{:x}", Sha256::digest(agent_id.as_bytes()))
}

fn require_primary(agent_id: &str) -> Result<AgentConfigRust, String> {
    let projects = read_current_projects_for_agent_projection()?;
    current_primary_agent(agent_id, &projects).map(|(_, agent)| agent)
        .ok_or_else(|| "Primary Session unavailable or workspace mode changing".to_string())
}

fn require_personal(agent_id: &str) -> Result<AgentConfigRust, String> {
    let agent = read_agent(agent_id)?;
    if agent.team_primary || effective_mode(agent_id, agent.enabled) != AgentWorkspaceMode::PersonalProactive
        || project_id_for_agent(agent_id).is_none()
    {
        return Err("not_personal_proactive".into());
    }
    Ok(agent)
}

pub(crate) fn primary_agent_for_project(project_id: &str) -> Option<AgentConfigRust> {
    let projects = read_current_projects_for_agent_projection().ok()?;
    let agent_id = agent_id_for_project_in(&projects, project_id)?;
    let (current_project, agent) = current_primary_agent(agent_id, &projects)?;
    (current_project == project_id).then_some(agent)
}

fn current_primary_agent<'a>(agent_id: &str, projects: &'a [PartialProjectEntry]) -> Option<(&'a str, AgentConfigRust)> {
    let project_id = project_id_for_agent_in(projects, agent_id)?;
    let mut agent = read_agent(agent_id).ok()?;
    let mode = effective_mode_in(projects, &agent);
    if agent.primary_session_id.is_none() {
        agent.team_primary = mode == AgentWorkspaceMode::TeamAi;
    }
    (agent.primary_matches(mode)
        && !is_agent_workspace_archived_in(&agent, projects)).then_some((project_id, agent))
}

/// Legacy Cron stored the Agent ID as the Task workspace ID. Resolve that
/// historical shape only when its saved path still identifies that Agent.
pub(crate) fn primary_task_project(workspace_id: &str, workspace_path: &str) -> Option<(String, AgentConfigRust)> {
    if let Some(agent) = primary_agent_for_project(workspace_id) {
        return Some((workspace_id.to_owned(), agent));
    }
    let project_id = project_id_for_agent(workspace_id)?;
    let agent = primary_agent_for_project(&project_id)?;
    let matched = agent.id == workspace_id && crate::cron_task::normalize_path(workspace_path)
        == crate::cron_task::normalize_path(&agent.resolved_workspace_path);
    matched.then_some((project_id, agent))
}

pub(crate) async fn ensure_primary_session<R: Runtime>(
    app: &AppHandle<R>,
    agent_id: &str,
) -> Result<String, String> {
    let mutation = primary_mutation_lock(agent_id).lock_owned().await;
    let agent = require_primary(agent_id)?;
    let manager = app.state::<ManagedSidecarManager>();
    if let Some(id) = agent.primary_session_id.as_ref() {
        if crate::sidecar::session_lifecycle::session_exists_for_continuation(&manager, id)? {
            return Ok(id.clone());
        }
    }
    let change = change_primary(app, agent, None, PrimarySource::Desktop, None).await?;
    drop(mutation);
    sync_current_live_bindings(app, agent_id, &change.session_id).await;
    Ok(change.session_id)
}

pub(crate) async fn rotate_desktop<R: Runtime>(
    app: &AppHandle<R>,
    agent_id: &str,
    source: &str,
    selection: Option<Value>,
) -> Result<PrimarySessionChange, String> {
    let mutation = primary_mutation_lock(agent_id).lock_owned().await;
    let agent = require_primary(agent_id)?;
    if agent.primary_session_id.as_deref() != Some(source) {
        return Err("stale_primary".into());
    }
    let refresh = selection.is_some() && !agent.team_primary;
    let change = change_primary(app, agent, selection, PrimarySource::Desktop, None).await?;
    drop(mutation);
    sync_current_live_bindings(app, agent_id, &change.session_id).await;
    if refresh {
        reload_runtime_default(app, agent_id).await;
    }
    Ok(change)
}

/// The Agent default is already committed. A sync only changes the current primary Session.
pub(super) fn settings_sync_binding_ids(bindings: Vec<PrimaryImBinding>) -> Vec<(String, String)> {
    let mut ids: Vec<_> = bindings.into_iter().map(|item| (item.channel_id, item.session_key)).collect();
    ids.sort();
    ids
}

pub(super) async fn rotate_for_settings_sync<R: Runtime>(
    app: &AppHandle<R>,
    agent_id: &str,
    source: &str,
    expected_bindings: &[(String, String)],
    selection: Value,
) -> Result<(), String> {
    let mutation = primary_mutation_lock(agent_id).lock_owned().await;
    let agent = require_personal(agent_id)?;
    if agent.primary_session_id.as_deref() != Some(source)
        || primary_im_bindings_for_session(source)
            .is_none_or(|bindings| settings_sync_binding_ids(bindings) != expected_bindings)
    {
        return Err("Primary Session binding changed".into());
    }
    let change = change_primary(app, agent, Some(selection), PrimarySource::Channel, None).await?;
    drop(mutation);
    sync_current_live_bindings(app, agent_id, &change.session_id).await;
    Ok(())
}

pub(super) async fn rotate_from_peer<R: Runtime>(
    app: &AppHandle<R>,
    agent_id: &str,
    channel_id: &str,
    key: &str,
    model_selection: (Option<&str>, &Value),
) -> Result<Option<PrimarySessionChange>, String> {
    let mutation = primary_mutation_lock(agent_id).lock_owned().await;
    let agent = read_agent(agent_id)?;
    if !has_binding(&agent, channel_id, key) || !personal_peer_admission(&agent, true)? {
        return Ok(None);
    }
    let (expected, plan) = model_selection;
    if agent.primary_session_id.as_deref() != expected {
        return Err("stale_primary".into());
    }
    let source = PrimarySource::PeerModel { agent_effort: plan["agentReasoningEffort"].as_str() };
    let change = change_primary(app, agent, Some(plan["birth"].clone()), source, None).await?;
    drop(mutation);
    sync_current_live_bindings(app, agent_id, &change.session_id).await;
    reload_runtime_default(app, agent_id).await;
    Ok(Some(change))
}

async fn reload_runtime_default<R: Runtime>(app: &AppHandle<R>, agent_id: &str) {
    let patch = super::types::AgentConfigPatch {
        runtime: read_agent(agent_id)
            .ok()
            .and_then(|current| current.runtime),
        ..Default::default()
    };
    if let Err(error) = super::reload_agent_config_from_disk(
        app,
        app.state::<ManagedAgents>().inner(),
        app.state::<ManagedSidecarManager>().inner(),
        agent_id.to_owned(),
        patch,
    )
    .await
    {
        ulog_warn!("[primary-session] Runtime default reload failed: {}", error);
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrimarySessionId {
    session_id: String,
}

#[tauri::command]
pub async fn cmd_ensure_primary_session<R: Runtime>(
    app: AppHandle<R>,
    agent_id: String,
) -> Result<PrimarySessionId, String> {
    ensure_primary_session(&app, &agent_id)
        .await
        .map(|session_id| PrimarySessionId { session_id })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrimaryImCandidate {
    #[serde(flatten)]
    binding: PrimaryImBinding,
    display_name: String,
    channel_name: String,
    platform: super::types::ImPlatform,
}

async fn candidate_peers(
    agents: &ManagedAgents,
    agent: &AgentConfigRust,
) -> Vec<PrimaryImCandidate> {
    let mut candidates = Vec::new();
    for channel in &agent.channels {
        let live = live_channel(agents, &agent.id, &channel.id).await;
        let health = match &live {
            Some(channel) => channel.health.get_state().await,
            None => {
                HealthManager::new(agent_channel_health_path(&agent.id, &channel.id))
                    .get_state()
                    .await
            }
        };
        let mut peers = std::collections::BTreeMap::new();
        for peer in health
            .peer_session_history
            .into_iter()
            .filter(|peer| peer.source_type == ImSourceType::Private)
        {
            peers.insert(
                canonical_agent_peer_key(&agent.id, &peer.session_key).into_owned(),
                (Some(peer.source_id), peer.source_display_name),
            );
        }
        for peer in health
            .active_sessions
            .into_iter()
            .filter(|peer| peer.source_type == ImSourceType::Private)
        {
            peers
                .entry(canonical_agent_peer_key(&agent.id, &peer.session_key).into_owned())
                .or_insert((peer.source_id, peer.source_display_name));
        }
        if let Some(live) = live {
            for peer in live
                .router
                .lock()
                .await
                .active_sessions()
                .into_iter()
                .filter(|peer| peer.source_type == ImSourceType::Private)
            {
                peers
                    .entry(canonical_agent_peer_key(&agent.id, &peer.session_key).into_owned())
                    .or_insert((peer.source_id, peer.source_display_name));
            }
        }
        for (session_key, (source_id, display)) in peers {
            let display_name = display
                .or_else(|| source_id.clone())
                .unwrap_or_else(|| session_key.clone());
            candidates.push(PrimaryImCandidate {
                binding: PrimaryImBinding {
                    channel_id: channel.id.clone(),
                    session_key,
                    source_id,
                },
                display_name,
                channel_name: channel
                    .name
                    .clone()
                    .unwrap_or_else(|| channel.channel_type.to_string()),
                platform: channel.channel_type.clone(),
            });
        }
    }
    candidates
}

#[tauri::command]
pub async fn cmd_list_agent_private_im_candidates(
    agents: tauri::State<'_, ManagedAgents>,
    agent_id: String,
) -> Result<Vec<PrimaryImCandidate>, String> {
    let agent = require_personal(&agent_id)?;
    Ok(candidate_peers(&agents, &agent).await)
}

#[tauri::command]
pub async fn cmd_update_primary_im_binding<R: Runtime>(
    app: AppHandle<R>,
    agent_id: String,
    channel_id: String,
    session_key: String,
    bind: bool,
) -> Result<(), String> {
    let _channels = lock_agent_channel_lifecycles(&agent_id, std::slice::from_ref(&channel_id)).await;
    let _mutation = primary_mutation_lock(&agent_id).lock_owned().await;
    let agent = require_personal(&agent_id)?;
    let session_key = canonical_agent_peer_key(&agent_id, &session_key);
    let candidate = if bind {
        let agents = app.state::<ManagedAgents>();
        Some(candidate_peers(&agents, &agent).await.into_iter()
            .map(|candidate| candidate.binding)
            .find(|binding| binding.channel_id == channel_id && binding.session_key == session_key)
            .ok_or("Primary Session bindings must be existing private chats in this Agent")?)
    } else {
        None
    };
    let existing = agent.primary_session_im_bindings.as_deref().unwrap_or_default()
        .iter().find(|binding| binding.channel_id == channel_id
            && canonical_agent_peer_key(&agent_id, &binding.session_key) == session_key);
    if bind == existing.is_some() {
        return Ok(());
    }
    let commit = || {
        let result = update_agent(&agent_id, |row| {
            let fresh: AgentConfigRust = serde_json::from_value(row.clone()).map_err(|error| error.to_string())?;
            if effective_mode(&agent_id, fresh.enabled) != AgentWorkspaceMode::PersonalProactive
                || !fresh.channels.iter().any(|channel| channel.id == channel_id)
            {
                return Err("Primary Session binding is no longer available".into());
            }
            let mut bindings = fresh.primary_session_im_bindings.unwrap_or_default();
            if let Some(binding) = &candidate {
                bindings.push(binding.clone());
            } else {
                bindings.retain(|binding| {
                    binding.channel_id != channel_id
                        || canonical_agent_peer_key(&agent_id, &binding.session_key) != session_key
                });
            }
            row["primarySessionImBindings"] = json!(bindings);
            Ok(())
        });
        // rename can publish the intent before the parent-directory fsync reports failure.
        if let Err(error) = &result {
            if read_agent(&agent_id).is_ok_and(|fresh| has_binding(&fresh, &channel_id, &session_key) == bind) {
                ulog_warn!("[primary-session] Binding was committed before config reported an error: {}", error);
                return Ok(());
            }
        }
        result
    };
    match (agent.primary_session_id.as_deref(), candidate.as_ref(), existing) {
        (session_id, Some(binding), _) => {
            let agents = app.state::<ManagedAgents>();
            let live = live_channel(&agents, &agent_id, &channel_id).await;
            // Publish under the same peer fence that protects ordinary Session
            // mutations. The old route must not acquire a new setting after this commit.
            let _peer = match &live {
                Some(channel) => Some(channel.lock_peer(&session_key).await),
                None => None,
            };
            commit()?;
            if let (Some(channel), Some(session_id)) = (live, session_id) {
                let manager = app.state::<ManagedSidecarManager>();
                if let Err(error) = project_bound_peer(
                    &channel.router, &channel.health, &channel.consumers, &manager,
                    &binding.channel_id, &session_key, session_id,
                ).await {
                    ulog_warn!("[primary-session] Channel {} projection failed: {}", channel_id, error);
                }
            }
        }
        (Some(session_id), None, Some(binding)) => {
            let binding = PrimaryImBinding { session_key: session_key.to_string(), ..binding.clone() };
            project_demoted_peer(&app, &agent_id, &binding, session_id, false, commit).await?;
        }
        _ => commit()?,
    }
    change_event(&app, &agent_id);
    Ok(())
}

fn same_peer(a: &PrimaryImBinding, b: &PrimaryImBinding) -> bool {
    a.channel_id == b.channel_id && a.session_key == b.session_key
}

/// Caller holds the Channel lifecycle and primary mutation fences. A stopped
/// Channel can still have an older shared projection after one or more rotations.
async fn project_demoted_peer<R: Runtime>(
    app: &AppHandle<R>,
    agent_id: &str,
    binding: &PrimaryImBinding,
    session_id: &str,
    retain: bool,
    commit: impl FnOnce() -> Result<(), String> + Send,
) -> Result<(), String> {
    let agents = app.state::<ManagedAgents>();
    let manager = app.state::<ManagedSidecarManager>();
    let key = &binding.session_key;
    if let Some(channel) = live_channel(&agents, agent_id, &binding.channel_id).await {
        let _peer = channel.lock_peer(key).await;
        if retain {
            project_bound_peer(
                &channel.router,
                &channel.health,
                &channel.consumers,
                &manager,
                &binding.channel_id,
                key,
                session_id,
            )
            .await?;
            return commit();
        }
        let old = channel
            .router
            .lock()
            .await
            .get_peer_session(key)
            .map(|peer| peer.session_id.clone());
        if let Some(old) = old {
            drop_live_peer_route(
                &channel.router,
                &channel.health,
                &channel.consumers,
                &manager,
                &binding.channel_id,
                key,
                &old,
                commit,
            )
            .await
        } else {
            commit()
        }
    } else {
        let health = HealthManager::new(agent_channel_health_path(agent_id, &binding.channel_id));
        let mut state = health.get_state().await;
        let removed: Vec<_> = state.active_sessions.extract_if(.., |peer| {
            canonical_agent_peer_key(agent_id, &peer.session_key) == key.as_str()
        }).collect();
        if removed.is_empty() && !retain {
            return commit();
        }
        let history = merge_peer_history(
            Some(agent_id),
            state.peer_session_history.into_iter().chain(removed.iter().map(PeerSessionHistory::from_active)),
        );
        if retain {
            let Some((peer, workspace)) = history.get(key)
                .filter(|peer| peer.source_type == ImSourceType::Private)
                .zip(persisted_session_workspace(session_id))
            else { return commit(); };
            state.active_sessions.push(ImActiveSession {
                session_key: key.clone(),
                session_id: session_id.to_owned(),
                source_type: peer.source_type.clone(),
                source_id: Some(peer.source_id.clone()),
                source_display_name: peer.source_display_name.clone(),
                last_sender_name: removed.iter().max_by_key(|peer| peer.last_observed_activity())
                    .and_then(|peer| peer.last_sender_name.clone()),
                workspace_path: workspace.agent_dir,
                message_count: 0,
                metadata_birth_pending: false,
                metadata_indexed: true,
                last_active: peer.last_active.map(|time| time.to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true)).unwrap_or_default(),
            });
        }
        let mut history: Vec<_> = history.into_values().collect();
        history.sort_unstable_by(|a, b| a.session_key.cmp(&b.session_key));
        let _projection = health.lock_active_sessions_projection().await;
        health
            .persist_active_sessions_snapshot(state.active_sessions, history)
            .await?;
        commit()
    }
}

/// Reconcile a stale route under its existing exact peer fence.
async fn drop_live_peer_route(
    router: &Arc<Mutex<SessionRouter>>,
    health: &HealthManager,
    consumers: &ImConsumers,
    manager: &ManagedSidecarManager,
    channel_id: &str,
    key: &str,
    session_id: &str,
    commit: impl FnOnce() -> Result<(), String> + Send,
) -> Result<(), String> {
    let projection = health.lock_active_sessions_projection().await;
    let (mut sessions, history) = {
        let router = router.lock().await;
        (router.active_sessions(), router.peer_history())
    };
    let before = sessions.len();
    sessions.retain(|peer| peer.session_key != key || peer.session_id != session_id);
    if sessions.len() == before {
        return commit();
    }
    // Stage the durable projection without changing the router or consumer.
    // If the config commit fails, the old pointer still authorizes live traffic
    // and restores this peer on startup. A failed projection leaves unbind retryable.
    health.persist_active_sessions_snapshot(sessions, history).await?;
    commit()?;
    router.lock().await.remove_exact_peer_session(key, session_id);
    drop(projection);
    retire_primary_consumer(consumers, manager, channel_id, key, session_id).await;
    Ok(())
}

pub(super) async fn clear_unlisted_primary_route(
    router: &Arc<Mutex<SessionRouter>>,
    health: &HealthManager,
    consumers: &ImConsumers,
    manager: &ManagedSidecarManager,
    agent_id: &str,
    channel_id: &str,
    session_key: &str,
) -> Result<(), String> {
    let Ok(agent) = require_personal(agent_id) else {
        return Ok(());
    };
    if let Some(id) = agent
        .primary_session_id
        .as_deref()
        .filter(|_| !has_binding(&agent, channel_id, session_key))
    {
        drop_live_peer_route(
            router,
            health,
            consumers,
            manager,
            channel_id,
            session_key,
            id,
            || Ok(()),
        )
        .await?;
    }
    Ok(())
}

/// Start and recovery publish their actual Channel handle before this re-read.
/// A rotation during startup can then project either here or in its own scan.
pub(super) async fn sync_started_channel<R: Runtime>(
    app: &AppHandle<R>,
    agent_id: &str,
    channel_id: &str,
) {
    let _mutation = primary_mutation_lock(agent_id).lock_owned().await;
    let Ok(agent) = require_personal(agent_id) else {
        return;
    };
    if let Some(id) = agent.primary_session_id.as_deref() {
        let bindings: Vec<_> = agent
            .primary_session_im_bindings
            .unwrap_or_default()
            .into_iter()
            .filter(|binding| binding.channel_id == channel_id)
            .collect();
        sync_live_bindings(app, agent_id, &bindings, id).await;
    }
}

pub(crate) async fn reconcile_agent_mode<R: Runtime>(
    app: &AppHandle<R>,
    agent_id: &str,
) -> Result<(), String> {
    let channel_ids = read_agent_channel_ids_from_disk(agent_id)?;
    let _channels = lock_agent_channel_lifecycles(agent_id, &channel_ids).await;
    let _mutation = primary_mutation_lock(agent_id).lock_owned().await;
    let mut agent = read_agent(agent_id)?;
    if let Some(stored) = agent.primary_session_im_bindings.as_ref() {
        let mut canonical = stored.clone();
        canonical.retain(|binding| agent.channels.iter().any(|channel| channel.id == binding.channel_id));
        normalize_binding_keys(agent_id, &mut canonical);
        if canonical != *stored {
            update_agent(agent_id, |row| {
                row["primarySessionImBindings"] = json!(canonical);
                Ok(())
            })?;
            agent.primary_session_im_bindings = Some(canonical);
            change_event(app, agent_id);
        }
    }
    let agents = app.state::<ManagedAgents>();
    let archived = super::config_store::is_agent_workspace_archived(&agent);
    let mode = effective_mode(agent_id, agent.enabled);
    let team = mode == AgentWorkspaceMode::TeamAi;
    if team && !agent.team_heartbeat_independent {
        // Legacy Team AI used the combination of master and child gates.
        update_agent(agent_id, |row| {
            let fresh: AgentConfigRust = serde_json::from_value(row.clone()).map_err(|e| e.to_string())?;
            if !fresh.team_heartbeat_independent && effective_mode(agent_id, fresh.enabled) == mode {
                if !row["heartbeat"].is_object() {
                    row["heartbeat"] = json!(fresh.effective_heartbeat());
                }
                row["heartbeat"]["enabled"] = json!(fresh.effective_heartbeat().enabled);
                row["teamHeartbeatIndependent"] = json!(true);
            }
            Ok(())
        })?;
        change_event(app, agent_id);
    }
    if let Some(store) = crate::task::get_task_store() {
        let project = project_id_for_agent(agent_id);
        store.retire_primary_notifications(agent_id, project.as_deref(), team,
            archived || mode == AgentWorkspaceMode::Standard).await?;
    }
    if archived {
        return Ok(());
    }
    let previous = agent.primary_session_id.as_deref();
    let stored = agent
        .primary_session_im_bindings
        .as_deref()
        .unwrap_or_default();
    if team && agent.primary_matches(mode) {
        return Ok(());
    }
    if !agent.primary_matches(mode) {
        let Some(session_id) = previous else {
            return Ok(());
        };
        let manager = app.state::<ManagedSidecarManager>();
        if let Err(error) =
            crate::sidecar::start_headless_background_completion(app, &manager, session_id)
        {
            ulog_warn!(
                "[primary-session] Old Session background handoff failed: {}",
                error
            );
        }
        let mut ranked = Vec::new();
        for binding in stored.iter().filter(|_| !agent.team_primary) {
            let health =
                HealthManager::new(agent_channel_health_path(agent_id, &binding.channel_id));
            let state = health.get_state().await;
            let last_active = state.peer_session_history.iter()
                .filter(|peer| canonical_agent_peer_key(agent_id, &peer.session_key) == binding.session_key)
                .filter_map(|peer| peer.last_active)
                .chain(state.active_sessions.iter()
                    .filter(|peer| canonical_agent_peer_key(agent_id, &peer.session_key) == binding.session_key)
                    .filter_map(ImActiveSession::last_observed_activity))
                .max();
            ranked.push((binding, last_active));
        }
        ranked.sort_by_key(|(_, time)| std::cmp::Reverse(*time));
        for (index, (binding, _)) in ranked.into_iter().enumerate() {
            project_demoted_peer(app, agent_id, binding, session_id, !team && index == 0, || Ok(())).await?;
        }
        let mut changed = false;
        update_agent(agent_id, |row| {
            if row["primarySessionId"].as_str() == previous
                && effective_mode(agent_id, row["enabled"] == true) == mode
            {
                row["primarySessionId"] = Value::Null;
                row["teamPrimary"] = json!(false);
                changed = true;
            }
            Ok(())
        })?;
        if !changed {
            return Ok(());
        }
        change_event(app, agent_id);
        return Ok(());
    }
    if !matches!(agent.primary_im_auto_bind_state, Some(PrimaryImAutoBindState::Armed | PrimaryImAutoBindState::Consumed)) {
        for channel in &agent.channels {
            if super::health::bot_health_path(&channel.id).is_file() {
                super::health::migrate_bot_data_to_agent(&channel.id, agent_id);
            }
        }
    }
    let candidates = candidate_peers(&agents, &agent).await;
    let mut bindings: Vec<_> = stored
        .iter()
        .filter(|binding| {
            candidates
                .iter()
                .any(|candidate| same_peer(binding, &candidate.binding))
        })
        .cloned()
        .collect();
    let mut state = agent.primary_im_auto_bind_state;
    if let Some((next, migrated)) = plan_legacy_primary_im_migration(
        &agent,
        candidates
            .into_iter()
            .map(|candidate| (ImSourceType::Private, candidate.binding)),
    ) {
        state = Some(next);
        if let Some(binding) = migrated {
            if !bindings
                .iter()
                .any(|existing| same_peer(existing, &binding))
            {
                bindings.push(binding);
            }
        }
    }
    if state != agent.primary_im_auto_bind_state || bindings != stored {
        let mut changed = false;
        update_agent(agent_id, |row| {
            let fresh: AgentConfigRust =
                serde_json::from_value(row.clone()).map_err(|error| error.to_string())?;
            if effective_mode(agent_id, fresh.enabled) == AgentWorkspaceMode::PersonalProactive
                && fresh.primary_im_auto_bind_state == agent.primary_im_auto_bind_state
                && fresh.primary_session_im_bindings == agent.primary_session_im_bindings
            {
                row["primarySessionImBindings"] = json!(bindings);
                row["primaryImAutoBindState"] = json!(state);
                changed = true;
            }
            Ok(())
        })?;
        if !changed {
            return Ok(());
        }
        change_event(app, agent_id);
    }
    if let Some(session_id) = previous {
        sync_live_bindings(app, agent_id, &bindings, session_id).await;
    }
    Ok(())
}

fn personal_peer_admission(agent: &AgentConfigRust, bound: bool) -> Result<bool, String> {
    let personal = effective_mode(&agent.id, agent.enabled)
        == AgentWorkspaceMode::PersonalProactive
        && project_id_for_agent(&agent.id).is_some();
    if ((personal && agent.team_primary) || (!personal && !agent.team_primary && bound))
        && agent.primary_session_id.is_some()
        && !super::config_store::is_agent_workspace_archived(agent)
    {
        return Err("工作区正在切换模式，请稍后重试。".into());
    }
    Ok(personal && !agent.team_primary)
}

/// The inbound caller holds the primary mutation fence until it acquires
/// the peer fence. Work admitted before a projection change can finish there.
pub(super) async fn prepare_private_peer<R: Runtime>(
    app: &AppHandle<R>,
    agent_id: &str,
    channel_id: &str,
    key: &str,
    source_id: &str,
    router: &Arc<Mutex<SessionRouter>>,
    health: &HealthManager,
    rotate: bool,
) -> Result<Option<String>, String> {
    let agent = read_agent(agent_id)?;
    let bound = has_binding(&agent, channel_id, key);
    if !personal_peer_admission(&agent, bound)? {
        return Ok(None);
    }
    let first_private = if !bound
        && agent.primary_im_auto_bind_state == Some(PrimaryImAutoBindState::Armed)
        && !router.lock().await.knows_peer(key)
    {
        let projection = health.get_state().await;
        let known = projection
            .active_sessions
            .iter()
            .any(|peer| peer.session_key == key)
            || projection
                .peer_session_history
                .iter()
                .any(|peer| peer.session_key == key);
        (!known).then(|| PrimaryImBinding {
            channel_id: channel_id.to_string(),
            session_key: key.to_string(),
            source_id: Some(source_id.to_string()),
        })
    } else {
        None
    };
    if !bound && first_private.is_none() {
        return Ok(None);
    }
    let manager = app.state::<ManagedSidecarManager>();
    let existing = match agent.primary_session_id.as_ref() {
        Some(id)
            if !rotate
                && crate::sidecar::session_lifecycle::session_exists_for_continuation(
                    &manager, id,
                )? =>
        {
            Some(id)
        }
        _ => None,
    };
    if let Some(id) = existing {
        if let Some(binding) = first_private {
            let mut bindings = agent.primary_session_im_bindings.unwrap_or_default();
            bindings.push(binding);
            update_agent(agent_id, |row| commit_first_binding(row, &bindings))?;
            change_event(app, agent_id);
        }
        return Ok(Some(id.clone()));
    }
    let change = change_primary(app, agent, None, PrimarySource::Channel, first_private).await?;
    if !rotate {
        sync_current_live_bindings(app, agent_id, &change.session_id).await;
    }
    Ok(Some(change.session_id))
}

fn commit_first_binding(row: &mut Value, bindings: &[PrimaryImBinding]) -> Result<(), String> {
    if row["primaryImAutoBindState"] != json!(PrimaryImAutoBindState::Armed) {
        return Err("The automatic primary binding has already been settled".into());
    }
    row["primarySessionImBindings"] = json!(bindings);
    row["primaryImAutoBindState"] = json!(PrimaryImAutoBindState::Consumed);
    Ok(())
}

/// Restore an online Channel's private routes from the committed Agent pointer.
/// The previous binding is retained by SessionRouter as peer history.
pub(super) fn restore_primary_bindings(
    router: &mut SessionRouter,
    agent_id: &str,
    channel_id: &str,
    previous: &[super::types::ImActiveSession],
) -> bool {
    let Ok(agent) = require_personal(agent_id) else {
        return false;
    };
    let Some(target) = agent.primary_session_id.as_deref() else {
        return false;
    };
    if persisted_session_workspace(target).is_none() {
        return false;
    }
    let mut changed = false;
    for peer in router.active_sessions() {
        if peer.session_id == target && !has_binding(&agent, channel_id, &peer.session_key) {
            router.remove_exact_peer_session(&peer.session_key, target);
            changed = true;
        }
    }
    for binding in agent.primary_session_im_bindings.unwrap_or_default() {
        if binding.channel_id != channel_id {
            continue;
        }
        let session_key = canonical_agent_peer_key(agent_id, &binding.session_key);
        let activity = previous
            .iter()
            .find(|old| canonical_agent_peer_key(agent_id, &old.session_key) == session_key)
            .map(|old| old.last_active.as_str());
        router.stage_primary_session_binding(&session_key, target, activity);
        changed = true;
    }
    changed
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use axum::{extract::State, http::StatusCode, routing::post, Json, Router};
    use std::{
        fs,
        sync::atomic::{AtomicBool, AtomicUsize, Ordering},
    };

    #[test]
    fn concurrent_birth_and_rotation_publish_before_committing() {
        let home = tempfile::tempdir().unwrap();
        let output = crate::process_cmd::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "im::primary_session::tests::concurrent_birth_and_rotation_child",
            ])
            .env("HOME", home.path())
            .env("MYAGENTS_PRIMARY_SESSION_TEST_HOME", home.path())
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    struct BirthFixture {
        index: PathBuf,
        count: AtomicUsize,
        reject: AtomicBool,
    }

    async fn publish_fixture(
        State(fixture): State<Arc<BirthFixture>>,
        Json(payload): Json<Value>,
    ) -> (StatusCode, Json<Value>) {
        if fixture.reject.load(Ordering::SeqCst) {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({"error": "publication failed"})),
            );
        }
        assert_eq!(payload["projectId"], "project");
        if payload["origin"]["kind"] == "desktop" && payload["validateRuntimeSelection"].is_null() {
            for field in ["runtime", "runtimeSource", "providerId", "model", "providerExecutionIdentity"] {
                assert!(payload.get(field).is_none(), "default birth must resolve {field} from the Agent");
            }
        }
        let count = fixture.count.fetch_add(1, Ordering::SeqCst);
        let id = format!("session-{}", count + 1);
        assert_ne!(
            read_agent("agent").unwrap().primary_session_id.as_deref(),
            Some(id.as_str())
        );
        let row = json!({
            "id": id, "agentDir": payload["agentDir"], "projectId": payload["projectId"],
            "historyScope": payload["historyScope"],
            "runtime": "builtin", "configSnapshotAt": "2026-12-05T00:00:00Z",
            "runtimeBinding": { "family": "integrated", "id": "claude-agent-sdk" },
        });
        let row = if payload["runtime"] == "codex" {
            assert_eq!(payload["validateRuntimeSelection"], true);
            assert_eq!(payload["seedMaxPermission"], true);
            let mut row = row;
            row["runtime"] = json!("codex");
            row["runtimeSource"] = json!("system-cli");
            row["runtimeBinding"] = json!({ "family": "external", "id": "codex" });
            row["model"] = payload["model"].clone();
            row
        } else {
            row
        };
        let mut rows = crate::session_index::list(&fixture.index, None, None).unwrap_or_default();
        rows.push(row.clone());
        crate::session_index::seed(&fixture.index, &json!(rows));
        (StatusCode::OK, Json(json!({"session": row})))
    }

    #[tokio::test]
    async fn concurrent_birth_and_rotation_child() {
        let Some(home) = std::env::var_os("MYAGENTS_PRIMARY_SESSION_TEST_HOME") else {
            return;
        };
        let home = PathBuf::from(home);
        let data = home.join(".myagents");
        fs::create_dir_all(&data).unwrap();
        crate::session_index::seed(&data, &json!([]));
        fs::write(
            data.join("config.json"),
            json!({"agents":[
                {"id":"agent","name":"Personal","enabled":true,"primaryImAutoBindState":"armed","channels":[
                    {"id":"one","type":"telegram","enabled":false},
                    {"id":"two","type":"feishu","enabled":false},
                    {"id":"three","type":"telegram","enabled":false}
                ]},
                {"id":"legacy","name":"Legacy","enabled":true,"channels":[
                    {"id":"old","type":"telegram","enabled":false}
                ],"lastActivePrivateTarget":{"channelId":"old","sessionKey":"telegram:private:known","lastActiveAt":"2026-12-05T12:00:00Z"}}
            ]})
            .to_string(),
        )
        .unwrap();
        fs::write(
            data.join("projects.json"),
            json!([
                {"id":"project","agentId":"agent","path":home},
                {"id":"legacy-project","agentId":"legacy","path":home.join("legacy")}
            ]).to_string(),
        )
        .unwrap();
        fs::create_dir_all(home.join("legacy")).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let fixture = Arc::new(BirthFixture {
            index: data.to_path_buf(),
            count: AtomicUsize::new(0),
            reject: AtomicBool::new(false),
        });
        let routes = Router::new()
            .route("/sessions", post(publish_fixture))
            .route("/api/im/model-options", post(|| async {
                Json(json!({ "birth": {
                    "runtime": "codex", "runtimeSource": "system-cli", "model": "test-model",
                } }))
            }))
            .with_state(fixture.clone());
        let server =
            tauri::async_runtime::spawn(
                async move { axum::serve(listener, routes).await.unwrap() },
            );
        let app = tauri::test::mock_app();
        app.manage(ManagedAgents::default());
        let mut manager = crate::sidecar::SidecarManager::new();
        manager.insert_test_ready_global(port);
        app.manage(Arc::new(std::sync::Mutex::new(manager)) as ManagedSidecarManager);
        let handle = app.handle();

        let task_store = crate::task::TaskStore::new(data.clone());
        let task_app = crate::task_application::TaskApplication::new(&task_store, None);
        let input: crate::task::TaskCreateDirectInput = serde_json::from_value(json!({
            "name":"Primary result fixture", "executor":"agent", "workspaceId":"project", "workspacePath":home,
            "taskMdContent":"Report completion", "executionMode":"once",
        })).unwrap();
        let mut task = task_app.create_direct(input.clone()).await.unwrap();
        assert_eq!(task.notification.as_ref().unwrap().primary_session, Some(true));
        let mut ineligible = input;
        ineligible.workspace_id = "missing-project".into();
        ineligible.notification = Some(crate::task::NotificationConfig { primary_session: Some(true), ..Default::default() });
        assert!(task_app.create_direct(ineligible).await.is_err());

        // The dedicated IM leg and the main chat share one event, and each
        // persists its own attempt without requiring a published main chat.
        task.notification.as_mut().unwrap().im = Some(crate::task::notification::NotificationTarget::Conversation {
            address: crate::task::notification::ConversationRef { channel_id: "one".into(), session_key: "peer".into() },
        });
        crate::task::notification::record_event(&mut task, None, Some(("result", Some("execution-session"))));
        let [im, primary] = task.notification_deliveries.as_slice() else { panic!("expected IM and primary receipts") };
        assert_eq!(primary.primary_workspace_id.as_deref(), Some("project"));
        assert_eq!(primary.agent_id.as_deref(), Some("agent"));
        assert_eq!(im.paired_delivery_id.as_deref(), Some(primary.id.as_str()));
        assert_eq!(primary.paired_delivery_id.as_deref(), Some(im.id.as_str()));
        assert!(primary.target_session_id.is_none());

        let legacy_health = HealthManager::new(super::super::health::bot_health_path("old"));
        {
            let _lock = legacy_health.lock_active_sessions_projection().await;
            let old_peer = serde_json::from_value(json!({
                "sessionKey":"im:telegram:private:known", "sessionId":"legacy-session", "sourceType":"private",
                "sourceId":"known", "workspacePath":home.join("legacy"), "messageCount":3,
                "lastActive":"2026-12-05T12:00:00Z", "metadataIndexed":true,
            })).unwrap();
            legacy_health.persist_active_sessions_snapshot(vec![old_peer], Vec::new()).await.unwrap();
        }
        reconcile_agent_mode(handle, "legacy").await.unwrap();
        let legacy = read_agent("legacy").unwrap();
        assert_eq!(legacy.primary_im_auto_bind_state, Some(PrimaryImAutoBindState::Consumed));
        assert!(legacy.primary_session_id.is_none(), "migration must preserve lazy birth");
        let candidates = candidate_peers(&handle.state::<ManagedAgents>(), &legacy).await;
        let mut legacy_router = SessionRouter::new_for_agent(home.join("legacy"), "legacy".into());
        let legacy_health = HealthManager::new(agent_channel_health_path("legacy", "old")).get_state().await;
        legacy_router.restore_peer_history(legacy_health.peer_session_history);
        legacy_router
            .restore_sessions(&legacy_health.active_sessions)
            .await
            .unwrap();
        assert_eq!(
            primary_peer_session("legacy", "old", "agent:legacy:telegram:private:known"),
            Some(None)
        );
        assert!(legacy_router.knows_peer("agent:legacy:telegram:private:known"));
        assert!(!legacy_router.knows_peer("im:telegram:private:known"));
        assert_eq!(candidates.len(), 1);
        assert!(has_binding(&legacy, "old", &candidates[0].binding.session_key));
        assert_eq!(candidates[0].binding.session_key, "agent:legacy:telegram:private:known");

        let peer_router = Arc::new(Mutex::new(SessionRouter::new(home.clone())));
        let peer_health = HealthManager::new(agent_channel_health_path("agent", "one"));
        let prepare = || async {
            let _primary = primary_mutation_lock("agent").lock_owned().await;
            prepare_private_peer(
                handle,
                "agent",
                "one",
                "telegram:private:peer",
                "peer",
                &peer_router,
                &peer_health,
                false,
            )
            .await
        };
        fixture.reject.store(true, Ordering::SeqCst);
        assert!(prepare().await.is_err());
        let after_failure = read_agent("agent").unwrap();
        assert_eq!(
            after_failure.primary_im_auto_bind_state,
            Some(PrimaryImAutoBindState::Armed)
        );
        assert!(after_failure.primary_session_im_bindings.is_none());
        assert!(after_failure.primary_session_id.is_none());
        fixture.reject.store(false, Ordering::SeqCst);

        let (a, b, c) = tokio::join!(
            ensure_primary_session(handle, "agent"),
            prepare(),
            ensure_primary_session(handle, "agent"),
        );
        assert_eq!(a.unwrap(), "session-1");
        assert_eq!(b.unwrap().as_deref(), Some("session-1"));
        assert_eq!(c.unwrap(), "session-1");
        assert_eq!(fixture.count.load(Ordering::SeqCst), 1);
        assert_eq!(
            primary_im_bindings_for_session("session-1").unwrap().len(),
            1
        );

        fixture.reject.store(true, Ordering::SeqCst);
        assert!(rotate_desktop(handle, "agent", "session-1", None)
            .await
            .is_err());
        assert_eq!(
            read_agent("agent").unwrap().primary_session_id.as_deref(),
            Some("session-1")
        );
        fixture.reject.store(false, Ordering::SeqCst);

        let (first, stale) = tokio::join!(
            rotate_desktop(handle, "agent", "session-1", None),
            rotate_desktop(handle, "agent", "session-1", None),
        );
        assert_eq!(first.unwrap().session_id, "session-2");
        assert_eq!(stale.unwrap_err(), "stale_primary");
        assert_eq!(fixture.count.load(Ordering::SeqCst), 2);
        assert!(persisted_session_workspace("session-1").is_some());
        assert!(primary_im_bindings_for_session("session-1").is_none());
        assert_eq!(
            primary_im_bindings_for_session("session-2").unwrap().len(),
            1
        );
        let offline = [
            ("one", "telegram:private:peer", "2026-12-05T12:00:00Z"),
            ("two", "feishu:private:peer", "2026-12-05T11:00:00Z"),
            ("three", "agent:agent:telegram:private:other", "2026-12-05T10:00:00Z"),
        ];
        let bindings: Vec<_> = offline
            .iter()
            .map(|(channel, key, _)| PrimaryImBinding {
                channel_id: channel.to_string(),
                session_key: key.to_string(),
                source_id: Some("peer".into()),
            })
            .collect();
        for (channel, key, time) in offline {
            let health = HealthManager::new(agent_channel_health_path("agent", channel));
            let prior = serde_json::from_value(json!({
                "sessionKey": key, "sessionId": "session-1", "sourceType": "private",
                "sourceId": "peer", "workspacePath": home, "messageCount": 5,
                "metadataIndexed": true, "lastActive": time,
            }))
            .unwrap();
            let history = if channel == "three" {
                Vec::new()
            } else {
                let mut legacy_history = super::super::types::PeerSessionHistory::from_active(&prior);
                legacy_history.last_active = None;
                vec![legacy_history]
            };
            let mut active = vec![prior.clone()];
            if channel == "three" {
                let mut alias = prior;
                alias.session_key = "im:telegram:private:other".into();
                alias.session_id = "legacy-rotation".into();
                active.push(alias);
            }
            let _projection = health.lock_active_sessions_projection().await;
            health
                .persist_active_sessions_snapshot(active, history)
                .await
                .unwrap();
        }
        update_agent("agent", |agent| {
            agent["primarySessionImBindings"] = json!(bindings);
            Ok(())
        })
        .unwrap();
        let current_routes = || super::super::session_delivery::PrimaryPeerSessions::for_current_agent(read_agent("agent").unwrap()).unwrap();
        assert!(current_routes().accepts("three", &bindings[2].session_key, "session-2"));

        cmd_update_primary_im_binding(handle.clone(), "agent".into(), bindings[2].channel_id.clone(), bindings[2].session_key.clone(), false)
            .await
            .unwrap();
        assert!(!current_routes().accepts("three", &bindings[2].session_key, "session-2"));
        assert!(
            HealthManager::new(agent_channel_health_path("agent", "three"))
                .get_state()
                .await
                .active_sessions
                .is_empty()
        );
        let mut restored = SessionRouter::new(home.clone());
        let stale = serde_json::from_value(json!({
            "sessionKey": "agent:agent:telegram:private:other", "sessionId": "session-2",
            "sourceType": "private", "sourceId": "peer", "workspacePath": home, "messageCount": 0,
            "metadataIndexed": true, "lastActive": "2026-12-05T10:00:00Z",
        }))
        .unwrap();
        restored
            .restore_sessions(std::slice::from_ref(&stale))
            .await
            .unwrap();
        assert!(restored
            .get_peer_session("agent:agent:telegram:private:other")
            .is_some());
        assert!(restore_primary_bindings(
            &mut restored,
            "agent",
            "three",
            &[stale]
        ));
        assert!(restored
            .get_peer_session("agent:agent:telegram:private:other")
            .is_none());

        let mut oldest = HealthManager::new(agent_channel_health_path("agent", "two"))
            .get_state()
            .await;
        oldest.active_sessions[0].last_active =
            (chrono::Utc::now() - chrono::Duration::seconds(2)).to_rfc3339();
        restored
            .restore_sessions(&oldest.active_sessions)
            .await
            .unwrap();
        assert!(restore_primary_bindings(
            &mut restored,
            "agent",
            "two",
            &oldest.active_sessions
        ));
        let restored_peer = restored.get_peer_session("feishu:private:peer").unwrap();
        assert_eq!(restored_peer.session_id, "session-2");
        assert!(restored_peer.last_active.elapsed() > Duration::from_secs(1));

        update_agent("agent", |agent| {
            agent["enabled"] = json!(false);
            Ok(())
        })
        .unwrap();
        assert!(primary_config("session-2").is_none());
        assert!(has_committed_primary_pointer("session-2"));
        let (during_exit, role) = super::super::session_delivery::PrimaryPeerSessions::snapshot(&[read_agent("agent").unwrap()], Some("session-2"));
        assert!(role.is_none());
        assert!(!during_exit.accepts("one", "telegram:private:peer", "session-2"));
        assert!(!during_exit.accepts("two", "feishu:private:peer", "session-1"));
        assert!(
            prepare().await.is_err(),
            "no admission into the old shared route while mode is settling"
        );
        reconcile_agent_mode(handle, "agent").await.unwrap();
        assert!(super::super::session_delivery::PrimaryPeerSessions::read()
            .accepts("one", "telegram:private:peer", "session-2"));
        assert!(
            prepare_private_peer(handle, "agent", "one", "telegram:private:peer", "peer", &peer_router, &peer_health, true)
                .await
                .unwrap()
                .is_none()
        );
        assert!(read_agent("agent").unwrap().primary_session_id.is_none());
        assert!(!has_committed_primary_pointer("session-2"));
        let first = HealthManager::new(agent_channel_health_path("agent", "one"))
            .get_state()
            .await;
        let second = HealthManager::new(agent_channel_health_path("agent", "two"))
            .get_state()
            .await;
        assert_eq!(first.active_sessions[0].session_id, "session-2");
        assert_eq!(first.active_sessions[0].last_active, "2026-12-05T12:00:00Z");
        assert!(second.active_sessions.is_empty());
        assert_eq!(first.peer_session_history[0].last_active, "2026-12-05T12:00:00Z".parse().ok());
        assert_eq!(second.peer_session_history[0].last_active, "2026-12-05T11:00:00Z".parse().ok());
        update_agent("agent", |agent| { agent["enabled"] = json!(true); Ok(()) }).unwrap();
        reconcile_agent_mode(handle, "agent").await.unwrap();
        assert_eq!(read_agent("agent").unwrap().primary_session_im_bindings.unwrap(), bindings[..2]);

        let same_key = "agent:agent:telegram:private:peer";
        let owner = |channel| super::super::channel_sidecar_owner(Some(channel), same_key);
        let manager = handle.state::<ManagedSidecarManager>();
        {
            let mut manager = manager.lock().unwrap();
            manager.insert_test_ready_frontend_sidecar("shared", port, owner("one"));
            assert!(manager.add_session_owner("shared", owner("three")));
        }
        let consumers = ImConsumers::default();
        retire_primary_consumer(&consumers, &manager, "one", same_key, "shared").await;
        assert!(!manager.lock().unwrap().session_has_exact_owner("shared", &owner("one")));
        assert!(manager.lock().unwrap().session_has_exact_owner("shared", &owner("three")));
        retire_primary_consumer(&consumers, &manager, "three", same_key, "shared").await;

        // A prior independent IM conversation can remain on an offline Router
        // while the configured primary role has yet to publish its first Session.
        let key = "agent:agent:telegram:private:history-only";
        let history_health = Arc::new(HealthManager::new(agent_channel_health_path("agent", "three")));
        let peer = serde_json::from_value(json!({
            "sessionKey": key, "sourceType": "private", "sourceId": "history-only",
            "sourceDisplayName": "History only", "workspacePath": home, "sessionIds": ["session-1"],
        })).unwrap();
        {
            let _projection = history_health.lock_active_sessions_projection().await;
            history_health.persist_active_sessions_snapshot(Vec::new(), vec![peer]).await.unwrap();
        }
        update_agent("agent", |agent| { agent["enabled"] = json!(true); Ok(()) }).unwrap();
        cmd_update_primary_im_binding(handle.clone(), "agent".into(), "one".into(), bindings[0].session_key.clone(), false)
            .await.unwrap();
        cmd_update_primary_im_binding(handle.clone(), "agent".into(), "two".into(), bindings[1].session_key.clone(), false)
            .await.unwrap();
        cmd_update_primary_im_binding(handle.clone(), "agent".into(), "three".into(), key.into(), true).await.unwrap();
        assert_eq!(primary_peer_session("agent", "three", key), Some(None));
        assert!(!current_routes().accepts("three", key, "session-1"));

        let stale_router = Arc::new(Mutex::new(SessionRouter::new(home.clone())));
        let prior = serde_json::from_value(json!({
            "sessionKey": key, "sessionId": "session-1", "sourceType": "private", "sourceId": "history-only",
            "workspacePath": home, "messageCount": 4, "metadataIndexed": true,
            "lastActive": "2026-12-05T10:00:00Z",
        })).unwrap();
        stale_router
            .lock()
            .await
            .restore_sessions(&[prior])
            .await
            .unwrap();
        assert_eq!(
            stale_router
                .lock()
                .await
                .get_peer_session(key)
                .unwrap()
                .session_id,
            "session-1"
        );
        let peer_locks = PeerLocks::default();
        let workspace = home.to_str().unwrap();
        let selection = json!({ "selection": { "kind": "external-cli", "runtime": "codex", "runtimeSource": "system-cli", "model": "test-model" } });
        let menu = super::super::model_commands::ModelMenu { session_id: None, snapshot_at: None, observation: None, options: vec![selection.clone()] };
        let select = || async {
            let manager = handle.state::<ManagedSidecarManager>();
            super::super::model_commands::select_model(super::super::model_commands::SelectionContext {
                app: handle, manager: manager.inner(), router: &stale_router, health: &history_health,
                peer_locks: &peer_locks, session_key: key, agent_id: "agent", channel_id: "three", workspace,
            }, &menu, &selection).await
        };
        assert!(select().await.unwrap().starts_with("已创建并接管新会话"));
        assert_eq!(fixture.count.load(Ordering::SeqCst), 3);
        let agent = read_agent("agent").unwrap();
        assert_eq!(agent.primary_session_id.as_deref(), Some("session-3"));
        assert_eq!(agent.runtime.as_deref(), Some("codex"));
        assert_eq!(agent.runtime_config.unwrap()["model"], "test-model");
        assert!(select().await.is_err());
        assert_eq!(fixture.count.load(Ordering::SeqCst), 3);

        update_agent("agent", |agent| { agent["enabled"] = json!(false); Ok(()) }).unwrap();
        reconcile_agent_mode(handle, "agent").await.unwrap();
        let retained = HealthManager::new(agent_channel_health_path("agent", "three"))
            .get_state().await.active_sessions;
        assert_eq!(retained.len(), 1);
        assert_eq!(retained[0].session_id, "session-3");
        assert_eq!(retained[0].source_id.as_deref(), Some("history-only"));
        assert_eq!(retained[0].source_display_name.as_deref(), Some("History only"));
        assert!(retained[0].last_active.is_empty());

        // The same coordinator used by /new serializes both peers while a
        // channel can be preparing restore from its older saved projection.
        update_agent("agent", |agent| { agent["enabled"] = json!(true); Ok(()) }).unwrap();
        cmd_update_primary_im_binding(handle.clone(), "agent".into(), bindings[0].channel_id.clone(), bindings[0].session_key.clone(), true).await.unwrap();
        let rotate = |index: usize| {
            let (channel, peer) = [("one", "telegram:private:peer"), ("three", key)][index];
            let (router, health) = (&peer_router, &peer_health);
            async move {
                let _primary = primary_mutation_lock("agent").lock_owned().await;
                prepare_private_peer(handle, "agent", channel, peer, "peer", router, health, true)
                    .await.unwrap().unwrap()
            }
        };
        let reconnect = async {
            let mut router = SessionRouter::new(home.clone());
            router.restore_sessions(&retained).await.unwrap();
            restore_primary_bindings(&mut router, "agent", "three", &retained);
            router
        };
        let (a, b, mut reconnected) = tokio::join!(rotate(0), rotate(1), reconnect);
        assert_ne!(b, a);
        assert!(restore_primary_bindings(&mut reconnected, "agent", "three", &retained));
        assert_eq!(reconnected.get_peer_session(key).unwrap().session_id, b);
        assert_eq!(fixture.count.load(Ordering::SeqCst), 5);

        // Manually adding a known peer still leaves the first new private
        // chat eligible, including when it starts with /new.
        update_agent("agent", |agent| { agent["primaryImAutoBindState"] = json!(PrimaryImAutoBindState::Armed); Ok(()) }).unwrap();
        cmd_update_primary_im_binding(handle.clone(), "agent".into(), "three".into(), key.into(), false).await.unwrap();
        let fresh = "telegram:private:fresh";
        let created = {
            let _primary = primary_mutation_lock("agent").lock_owned().await;
            prepare_private_peer(handle, "agent", "one", fresh, "fresh", &peer_router, &peer_health, true)
                .await.unwrap().unwrap()
        };
        // A settings click based on the previous list still changes only
        // its requested peer after the first private message binds itself.
        cmd_update_primary_im_binding(handle.clone(), "agent".into(), "three".into(), key.into(), true)
            .await.unwrap();
        let agent = read_agent("agent").unwrap();
        assert_eq!(fixture.count.load(Ordering::SeqCst), 6);
        assert_eq!(agent.primary_session_id.as_deref(), Some(created.as_str()));
        assert_eq!(agent.primary_im_auto_bind_state, Some(PrimaryImAutoBindState::Consumed));
        let selected = agent.primary_session_im_bindings.unwrap();
        assert_eq!(selected.len(), 3);
        assert_eq!(selected[1].session_key, fresh);
        assert_eq!(selected[2].session_key, key);

        // Cross-role change, including a process observing the new Project
        // before reconciliation, must not reuse the other role's pointer.
        let projects_path = data.join("projects.json");
        let mut projects: Value = serde_json::from_slice(&fs::read(&projects_path).unwrap()).unwrap();
        projects[0]["purpose"] = json!("team-ai");
        fs::write(&projects_path, projects.to_string()).unwrap();
        assert!(primary_config(&created).is_none());
        assert!(ensure_primary_session(handle, "agent").await.is_err());
        reconcile_agent_mode(handle, "agent").await.unwrap();
        let (desktop, heartbeat) = tokio::join!(ensure_primary_session(handle, "agent"), ensure_primary_session(handle, "agent"));
        let team = desktop.unwrap();
        assert_eq!(heartbeat.unwrap(), team);
        assert_ne!(team, created);
        assert!(primary_config(&team).unwrap().team_primary);
        assert_eq!(primary_im_bindings_for_session(&team), Some(vec![]));
        assert!(require_personal("agent").is_err());
        assert!(personal_peer_admission(&read_agent("agent").unwrap(), true).is_ok_and(|p| !p));
        assert!(current_routes().accepts("one", &selected[0].session_key, "independent"));
        assert!(!current_routes().accepts("one", &selected[0].session_key, &team));
        reconcile_agent_mode(handle, "agent").await.unwrap();
        assert_eq!(ensure_primary_session(handle, "agent").await.unwrap(), team);
        let next = rotate_desktop(handle, "agent", &team, None).await.unwrap().session_id;
        assert_ne!(next, team);
        projects[0]["purpose"] = Value::Null;
        fs::write(&projects_path, projects.to_string()).unwrap();
        assert!(require_personal("agent").is_err());
        reconcile_agent_mode(handle, "agent").await.unwrap();
        assert!(read_agent("agent").unwrap().primary_session_id.is_none());
        assert_ne!(ensure_primary_session(handle, "agent").await.unwrap(), next);
        server.abort();
    }

    #[tokio::test]
    async fn unbind_keeps_live_route_until_projection_and_config_are_committed() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("state.json");
        fs::create_dir(&path).unwrap();
        let health = HealthManager::new(path.clone());
        let manager = crate::sidecar::create_sidecar_manager();
        let consumers = ImConsumers::default();
        let router = Arc::new(Mutex::new(SessionRouter::new(temp.path().to_owned())));
        let key = "agent:a:telegram:private:u";
        router.lock().await.stage_materialized_session_binding(key, "old");
        let committed = std::sync::atomic::AtomicBool::new(false);
        let unbind = || drop_live_peer_route(&router, &health, &consumers, &manager, "channel", key, "old", || {
            committed.store(true, Ordering::SeqCst);
            Ok(())
        });
        assert!(unbind().await.is_err());
        assert!(!committed.load(Ordering::SeqCst));
        assert!(router.lock().await.has_peer_session(key));

        fs::remove_dir(&path).unwrap();
        assert!(drop_live_peer_route(&router, &health, &consumers, &manager, "channel", key, "old",
            || Err("config rejected".into())).await.is_err());
        assert!(router.lock().await.has_peer_session(key));
        unbind().await.unwrap();
        assert!(committed.load(Ordering::SeqCst));
        assert!(!router.lock().await.has_peer_session(key));
    }

    #[test]
    fn peer_model_resets_only_the_observed_incompatible_agent_effort() {
        let snapshot = json!({
            "runtime":"dsh", "runtimeBinding":{"family":"integrated", "id":"dsh"},
            "providerId":"custom", "model":"low-only", "reasoningEffort":"default",
        });
        let peer = PrimarySource::PeerModel { agent_effort: Some("max") };
        let mut agent = json!({ "reasoningEffort":"max" });
        set_runtime_default(&mut agent, &snapshot, &PrimarySource::Desktop).unwrap();
        assert_eq!(agent["reasoningEffort"], "max");
        set_runtime_default(&mut agent, &snapshot, &peer).unwrap();
        assert_eq!(agent["reasoningEffort"], "default");
        agent["reasoningEffort"] = json!("low");
        set_runtime_default(&mut agent, &snapshot, &peer).unwrap();
        assert_eq!(agent["reasoningEffort"], "low");
    }

    #[test]
    fn unattended_session_permission_is_not_an_agent_default() {
        let mut agent = json!({
            "permissionMode":"plan","runtimePreference":{"family":"integrated","id":"claude-agent-sdk"},
            "runtimeConfig":{"envPolicy":"system","additionalArgs":["--old-runtime"]},
        });
        set_runtime_default(&mut agent, &json!({
            "runtime":"builtin","runtimeBinding":{"family":"integrated","id":"claude-agent-sdk"},
            "providerId":"provider","model":"model","permissionMode":"fullAgency",
        }), &PrimarySource::Desktop).unwrap();
        assert_eq!(agent["permissionMode"], "plan");
        set_runtime_default(&mut agent, &json!({
            "runtime":"codex","runtimeSource":"managed-provider","permissionMode":"no-restrictions",
            "runtimeBinding":{"family":"managed-provider","id":"managed-codex"},
        }), &PrimarySource::Desktop).unwrap();
        assert_eq!(agent["permissionMode"], "plan");
        assert!(agent["runtimeConfig"]["permissionMode"].is_null());
        assert!(agent["runtimeConfig"]["additionalArgs"].is_null());
        assert_eq!(agent["runtimeConfig"]["envPolicy"], "system");
    }
}
