// Heartbeat Runner for IM Bot
// Periodically checks a user-defined checklist and pushes results to IM.
// Supports active hours, instant wake (from cron completion), and dedup.

use std::sync::Arc;
use std::time::Duration;

use chrono::Timelike;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};
use tokio::sync::{mpsc, watch, Mutex, RwLock};

use crate::sidecar::ManagedSidecarManager;
use crate::{ulog_debug, ulog_info, ulog_warn};

use super::adapter::push_text_preferring_stream;
use super::health::{self, HealthManager};
use super::router::SessionRouter;
use super::types::{
    ActiveHours, HeartbeatConfig, HeartbeatWake, HostInteractionCapability, PendingCronEvent,
    WakeReason,
};
use super::{AnyAdapter, ChannelModelWorkGate, PeerLocks};

/// Response from sidecar /api/im/heartbeat endpoint
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HeartbeatResponse {
    status: String, // "silent" | "content" | "error"
    text: Option<String>,
    #[allow(dead_code)]
    reason: Option<String>,
    /// True only when SessionEngine accepted the injected turn. A birth-pending
    /// peer can consume its one-time materialization authority at this boundary.
    #[serde(default)]
    message_enqueued: bool,
}

fn cron_event_matches_session(event: &PendingCronEvent, session_key: &str) -> bool {
    event
        .target_session_key
        .as_deref()
        .map_or(true, |target| target == session_key)
}

fn snapshot_pending_cron_event_for_session(
    pending: &[PendingCronEvent],
    session_key: &str,
) -> Vec<PendingCronEvent> {
    pending
        .iter()
        .find(|event| cron_event_matches_session(event, session_key))
        .cloned()
        .map(|event| vec![event])
        .unwrap_or_default()
}

fn count_pending_cron_events_for_session(pending: &[PendingCronEvent], session_key: &str) -> usize {
    pending
        .iter()
        .filter(|event| cron_event_matches_session(event, session_key))
        .count()
}

pub(super) fn wake_for_pending_cron_event(event: &PendingCronEvent) -> HeartbeatWake {
    HeartbeatWake::new(WakeReason::CronComplete {
        task_id: event.task_id.clone(),
        summary: event.content.clone(),
    })
    .with_target(event.target_session_key.clone())
}

/// Heartbeat prompt sent to sidecar
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PrimaryWakeTarget<'a> {
    agent_id: &'a str,
    session_id: &'a str,
    generation: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct HeartbeatRequest<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    surface: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    primary_target: Option<PrimaryWakeTarget<'a>>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    manual_texts: Vec<String>,
    prompt: String,
    source: String,
    source_id: String,
    ack_max_chars: u32,
    is_high_priority: bool,
    host_interaction: HostInteractionCapability,
    /// SessionRouter-owned authority for materializing a Rust-minted peer
    /// session that has not reached SessionStore yet.
    metadata_birth_pending: bool,
    /// Pending cron events held by Rust as the authoritative payload (v0.2.4).
    /// When non-empty, the sidecar handler MUST use these instead of (or in
    /// addition to) the in-memory `systemEventQueue` — sidecar-side queue is
    /// downgraded to a transport buffer for legacy callers and is not durable
    /// across sidecar restarts. Serialized as `pendingCronEvents` (camelCase).
    /// Always sent (possibly empty) so the sidecar can detect "no body events,
    /// fall back to queue" by checking length, no `Option` wrapper needed.
    pending_cron_events: Vec<PendingCronEvent>,
}

fn heartbeat_prompt() -> String {
    let now_text = chrono::Local::now()
        .format("%Y-%m-%d %H:%M (%Z)")
        .to_string();
    format!(
        "This is a heartbeat from the system.\n\
             Read HEARTBEAT.md if it exists (workspace context). Follow it strictly.\n\
             Do not infer or repeat old tasks from prior chats.\n\
             If there is nothing that needs attention, reply exactly: HEARTBEAT_OK\n\
             If something needs attention, do NOT include \"HEARTBEAT_OK\"\n\
             \n\
             Current time: {}",
        now_text
    )
}

/// Personal wakes follow their main chat. A Team wake carries the exact
/// desktop Session whose direct turn was authorized by the host.
pub(crate) struct ManualPrimaryWake {
    pub team_session: Option<String>,
    pub text: Option<String>,
}

fn manual_texts_for(wakes: Vec<ManualPrimaryWake>, session: &str, team: bool) -> Option<Vec<String>> {
    let mut matching = wakes.into_iter().filter(|wake| wake.team_session.as_deref() == team.then_some(session)).peekable();
    matching.peek()?;
    Some(matching.filter_map(|wake| wake.text).collect())
}

/// The runner owns interval and manual wakes for both Agent modes.
pub(super) async fn run_agent_heartbeat<R: Runtime>(
    app: AppHandle<R>,
    agent_id: String,
    mode: super::types::AgentWorkspaceMode,
    mut config_rx: watch::Receiver<HeartbeatConfig>,
    mut wake_rx: mpsc::Receiver<ManualPrimaryWake>,
) {
    let period =
        |cfg: &HeartbeatConfig| Duration::from_secs(u64::from(cfg.interval_minutes.max(5)) * 60);
    let mut interval = tokio::time::interval(period(&config_rx.borrow()));
    interval.tick().await;
    let client = crate::local_http::json_client(Duration::from_secs(330));
    loop {
        let mut wakes = Vec::new();
        let manual = tokio::select! {
            _ = interval.tick() => false,
            changed = config_rx.changed() => {
                if changed.is_err() { break; }
                let next_period = period(&config_rx.borrow_and_update());
                if next_period != interval.period() {
                    interval = tokio::time::interval(next_period);
                    interval.tick().await;
                }
                // The previous runner treated a settings change as an ordinary
                // wake. Preserve its active-hours gate and check the new config now.
                false
            }
            wake = wake_rx.recv() => {
                let Some(wake) = wake else { break };
                wakes.push(wake);
                tokio::time::sleep(Duration::from_millis(250)).await;
                while let Ok(wake) = wake_rx.try_recv() { wakes.push(wake); }
                true
            }
        };
        let config = config_rx.borrow().clone();
        if !config.enabled
            || (!manual
                && config
                    .active_hours
                    .as_ref()
                    .is_some_and(|hours| !is_in_active_hours(hours)))
        {
            continue;
        }
        match mode {
            super::types::AgentWorkspaceMode::PersonalProactive | super::types::AgentWorkspaceMode::TeamAi => {
                if let Err(error) =
                    run_primary_heartbeat(&app, &agent_id, &client, &config, mode, wakes)
                        .await
                {
                    ulog_warn!(
                        "[agent-heartbeat] Primary tick failed for {}: {}",
                        agent_id,
                        error
                    );
                }
            }
            super::types::AgentWorkspaceMode::Standard => break,
        }
        if manual {
            interval.reset();
        }
    }
}

/// Keep the fixed primary-hb owner unique even if disable/re-enable replaces a
/// runner while its blocking ensure or its final release is still settling.
static PRIMARY_EXECUTING: std::sync::LazyLock<crate::keyed_lifecycle::KeyedLifecycleRegistry> =
    std::sync::LazyLock::new(crate::keyed_lifecycle::KeyedLifecycleRegistry::new);

async fn run_primary_heartbeat<R: Runtime>(
    app: &AppHandle<R>,
    agent_id: &str,
    client: &reqwest::Client,
    config: &HeartbeatConfig,
    mode: super::types::AgentWorkspaceMode,
    wakes: Vec<ManualPrimaryWake>,
) -> Result<(), String> {
    use crate::sidecar::{
        ensure_session_sidecar_with_lifecycle, release_session_sidecar, SidecarOwner,
    };
    // A tick or coalesced wake may already be queued when the Project is hidden.
    // Check before creating a primary, as well as at final Sidecar admission.
    let Some(agent) = super::primary_session::primary_heartbeat_agent(agent_id) else {
        return Ok(());
    };
    let team = mode == super::types::AgentWorkspaceMode::TeamAi;
    if agent.team_primary != team { return Ok(()); }
    let session_id = super::primary_session::ensure_primary_session(app, agent_id).await?;
    if super::primary_session::primary_config(&session_id).is_none_or(|current| current.team_primary != team) {
        return Ok(());
    }
    let manual = !wakes.is_empty();
    let manual_texts = if manual {
        let Some(texts) = manual_texts_for(wakes, &session_id, team) else { return Ok(()) };
        texts
    } else { Vec::new() };
    let workspace = crate::session_metadata::persisted_session_workspace(&session_id)
        .ok_or_else(|| "Primary session workspace is unavailable".to_string())?;
    let app_for_lease = app.clone();
    let sidecars = app.state::<ManagedSidecarManager>().inner().clone();
    let session_for_lease = session_id.clone();
    let agent_for_lease = agent_id.to_owned();
    let (ready, port_rx) = tokio::sync::oneshot::channel();
    // The sender is the RAII lease. Cancellation drops it even during ensure.
    // The custodian finishes the non-cancellable blocking ensure before cleanup
    // and holds the Agent's mutex through the exact session/owner release.
    let (lease, released) = tokio::sync::oneshot::channel::<()>();
    let custody = tauri::async_runtime::spawn(async move {
        let _executing = PRIMARY_EXECUTING.acquire(&[&agent_for_lease]).await;
        if ready.is_closed() {
            return;
        }
        let owner = SidecarOwner::Agent(format!("primary-hb:{agent_for_lease}"));
        let result = ensure_session_sidecar_with_lifecycle(
            app_for_lease,
            sidecars.clone(),
            session_for_lease.clone(),
            workspace.agent_dir.into(),
            owner.clone(),
        )
        .await;
        let _ = ready.send(result);
        let _ = released.await;
        if let Err(error) = release_session_sidecar(&sidecars, &session_for_lease, &owner).await {
            ulog_warn!(
                "[agent-heartbeat] Could not release primary Sidecar for {}: {}",
                session_for_lease,
                error
            );
        }
    });
    let result = match port_rx.await {
        Ok(Ok(sidecar)) => {
            let target = PrimaryWakeTarget { agent_id, session_id: &session_id, generation: sidecar.generation };
            dispatch_primary_heartbeat(app, target, client, sidecar.port, config, manual, manual_texts).await
        }
        Ok(Err(error)) => Err(error),
        Err(_) => Err("Primary heartbeat Sidecar ensure interrupted".to_owned()),
    };
    drop(lease);
    custody.await.map_err(|error| error.to_string())?;
    result
}

async fn dispatch_primary_heartbeat<R: Runtime>(
    app: &AppHandle<R>,
    target: PrimaryWakeTarget<'_>,
    client: &reqwest::Client,
    port: u16,
    config: &HeartbeatConfig,
    manual: bool,
    manual_texts: Vec<String>,
) -> Result<(), String> {
    use super::primary_session::primary_im_bindings_for_session;
    use super::session_delivery::{primary_live_targets, push_assistant_text_to_targets};
    let session_id = target.session_id;
    let Some(bindings) = primary_im_bindings_for_session(session_id) else {
        return Ok(());
    };
    let agents = app.state::<super::ManagedAgents>();
    let targets = primary_live_targets(Some(agents.inner()), None, session_id, &bindings).await;
    let mut request = HeartbeatRequest {
        surface: Some("primary-desktop"),
        primary_target: Some(target),
        manual_texts,
        prompt: heartbeat_prompt(),
        source: "desktop".to_owned(),
        source_id: String::new(),
        ack_max_chars: config.ack_max_chars.unwrap_or(300),
        is_high_priority: manual,
        host_interaction: HostInteractionCapability::none(),
        metadata_birth_pending: false,
        pending_cron_events: Vec::new(),
    };
    if let Some(first) = targets.first() {
        let platform = first.adapter.routing_platform()?;
        request.surface = Some("primary-im");
        request.source = format!("{platform}_private");
        request.source_id = first.chat_id.clone();
        request.host_interaction = HostInteractionCapability::for_platform(&platform);
    }
    let reply: HeartbeatResponse = client
        .post(format!("http://127.0.0.1:{port}/api/im/heartbeat"))
        .json(&request)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|error| error.to_string())?
        .json()
        .await
        .map_err(|error| error.to_string())?;
    match reply.status.as_str() {
        "silent" | "suppressed" => Ok(()),
        "content" => {
            if let (Some(text), Some(current)) = (
                reply
                    .text
                    .as_deref()
                    .filter(|text| !text.trim().is_empty() && text.trim() != "HEARTBEAT_OK"),
                primary_im_bindings_for_session(session_id),
            ) {
                push_assistant_text_to_targets(
                    Some(agents.inner()),
                    None,
                    session_id,
                    text,
                    &current,
                )
                .await;
            }
            Ok(())
        }
        _ => Err(reply.text.or(reply.reason).unwrap_or(reply.status)),
    }
}

/// HeartbeatRunner manages the periodic heartbeat loop for an IM Bot.
pub struct HeartbeatRunner {
    bot_label: String, // e.g. "feishu_mino" or "@mino115_bot" for log identification
    config: Arc<RwLock<HeartbeatConfig>>,
    last_push_text: Arc<Mutex<Option<String>>>,
    last_error_text: Arc<Mutex<Option<String>>>, // Last error from heartbeat for user notification
    http_client: reqwest::Client,
    executing: Arc<Mutex<bool>>,
    // Hot-reloadable config refs — needed to sync AI config when waking up an idle-collected sidecar
    host_interaction: HostInteractionCapability,
    /// Pending cron events shared with `ImBotInstance` (v0.2.4). Snapshot in
    /// run_once → ship to sidecar via HeartbeatRequest body → clear delivered
    /// entries only after IM push success. Same Arc as the bot instance, so
    /// deliver-side appends and runner-side clears coordinate without IPC.
    pending_cron_events: Arc<Mutex<Vec<PendingCronEvent>>>,
    model_work_gate: Arc<ChannelModelWorkGate>,
    /// Self-wake channel (clone of the same `mpsc::Sender` whose `Receiver`
    /// drives `run_loop`). Used at the end of `run_once` to cascade-trigger
    /// the next iteration when there are still pending cron events: the
    /// run_once contract is "process at most one cron event per cycle" (so
    /// the AI can't accidentally drop a relay by under-quoting a multi-event
    /// prompt), and without cascade the second event would wait a full
    /// heartbeat interval. Each successful delivery targets the next queue
    /// entry, so one Channel can drain events for multiple private peers.
    self_wake_tx: mpsc::Sender<HeartbeatWake>,
}

impl HeartbeatRunner {
    /// Create a new HeartbeatRunner.
    /// Returns (runner, config_arc) — caller keeps the config arc for hot-updating.
    pub(crate) fn new(
        config: HeartbeatConfig,
        bot_label: String,
        host_interaction: HostInteractionCapability,
        pending_cron_events: Arc<Mutex<Vec<PendingCronEvent>>>,
        model_work_gate: Arc<ChannelModelWorkGate>,
        self_wake_tx: mpsc::Sender<HeartbeatWake>,
    ) -> (Self, Arc<RwLock<HeartbeatConfig>>) {
        let config = Arc::new(RwLock::new(config));
        let runner = Self {
            bot_label,
            config: Arc::clone(&config),
            last_push_text: Arc::new(Mutex::new(None)),
            last_error_text: Arc::new(Mutex::new(None)),
            http_client: crate::local_http::json_client(Duration::from_secs(330)), // 5.5 min (heartbeat timeout is 5 min)
            executing: Arc::new(Mutex::new(false)),
            host_interaction,
            pending_cron_events,
            model_work_gate,
            self_wake_tx,
        };
        (runner, config)
    }

    /// Main heartbeat loop. Runs until shutdown signal.
    pub(crate) async fn run_loop<R: Runtime>(
        self,
        mut shutdown_rx: watch::Receiver<bool>,
        mut wake_rx: mpsc::Receiver<HeartbeatWake>,
        router: Arc<Mutex<SessionRouter>>,
        sidecar_manager: ManagedSidecarManager,
        adapter: Arc<AnyAdapter>,
        app_handle: AppHandle<R>,
        peer_locks: PeerLocks,
        health: Arc<HealthManager>,
        agent_id: String,
        workspace_path: String,
    ) {
        let initial_interval = {
            let cfg = self.config.read().await;
            Duration::from_secs(cfg.interval_minutes.max(5) as u64 * 60)
        };
        let mut interval = tokio::time::interval(initial_interval);
        // Skip the first immediate tick
        interval.tick().await;

        ulog_info!(
            "[heartbeat] Runner started for {} (interval={}min)",
            self.bot_label,
            initial_interval.as_secs() / 60
        );

        let mut consecutive_errors: u32 = 0;
        let mut pause_notified = false;
        const MAX_CONSECUTIVE_ERRORS: u32 = 3;

        loop {
            // Check if interval needs updating
            {
                let cfg = self.config.read().await;
                let desired = Duration::from_secs(cfg.interval_minutes.max(5) as u64 * 60);
                if desired != interval.period() {
                    ulog_info!(
                        "[heartbeat] Interval changed to {}min",
                        desired.as_secs() / 60
                    );
                    interval = tokio::time::interval(desired);
                    interval.tick().await; // skip immediate tick
                                           // Config changed — reset error counter to give the new config a chance
                    consecutive_errors = 0;
                    pause_notified = false;
                }
            }

            // Back off: if too many consecutive errors, skip this cycle to stop
            // injecting heartbeat prompts into a broken session (e.g. context overflow)
            if consecutive_errors >= MAX_CONSECUTIVE_ERRORS {
                ulog_warn!(
                    "[heartbeat] {} consecutive errors for {}, pausing until config change or success",
                    consecutive_errors, self.bot_label
                );

                // Notify user via IM on first pause (not on every skipped tick)
                if !pause_notified {
                    pause_notified = true;
                    let notify_target = {
                        let rg = router.lock().await;
                        rg.find_any_peer_session()
                    };
                    if let Some((_session_key, _source, source_id)) = notify_target {
                        let error_detail = self.last_error_text.lock().await.take().map(|d| {
                            if d.len() > 200 {
                                format!("{}...", &d[..200])
                            } else {
                                d
                            }
                        });
                        let msg = if let Some(detail) = error_detail {
                            format!(
                                "[MyAgents] {} 心跳连续 {} 次失败，已暂停。\n\n错误: {}\n\n请在客户端重启该 Channel 或开始新对话以恢复。",
                                self.bot_label, MAX_CONSECUTIVE_ERRORS, detail
                            )
                        } else {
                            format!(
                                "[MyAgents] {} 心跳连续 {} 次失败，已暂停。请在客户端重启该 Channel 或开始新对话以恢复。",
                                self.bot_label, MAX_CONSECUTIVE_ERRORS
                            )
                        };
                        if let Err(e) =
                            push_text_preferring_stream(adapter.as_ref(), &source_id, &msg).await
                        {
                            ulog_warn!("[heartbeat] Failed to send pause notification: {}", e);
                        }
                    }
                }

                // Wait for either shutdown, wake signal (config change), or next interval
                tokio::select! {
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() { break; }
                    }
                    Some(_) = wake_rx.recv() => {
                        // Config change or external wake — reset and retry
                        consecutive_errors = 0;
                        pause_notified = false;
                        ulog_info!("[heartbeat] {} resuming after wake signal", self.bot_label);
                        interval.reset();
                    }
                    _ = interval.tick() => {
                        // Still paused — skip this tick
                        continue;
                    }
                }
                continue;
            }

            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        ulog_info!("[heartbeat] Shutdown signal received, exiting");
                        break;
                    }
                }
                _ = interval.tick() => {
                    let ok = self.run_once(
                        HeartbeatWake::new(WakeReason::Interval),
                        &router,
                        &sidecar_manager,
                        &adapter,
                        &app_handle,
                        &peer_locks,
                        &health,
                        &agent_id,
                        &workspace_path,
                    ).await;
                    if ok { consecutive_errors = 0; } else { consecutive_errors += 1; }
                }
                Some(reason) = wake_rx.recv() => {
                    // Coalesce: drain any additional wake signals within 250ms window
                    let mut reasons = vec![reason];
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    while let Ok(r) = wake_rx.try_recv() {
                        reasons.push(r);
                    }

                    // Use highest-priority wake; for equal priority preserve explicit routing metadata.
                    let best_wake = reasons.into_iter()
                        .max_by_key(|w| {
                            (
                                u8::from(w.is_high_priority()),
                                u8::from(w.target_session_key.is_some()),
                            )
                        })
                        .unwrap_or_else(|| HeartbeatWake::new(WakeReason::Interval));

                    let ok = self.run_once(
                        best_wake,
                        &router,
                        &sidecar_manager,
                        &adapter,
                        &app_handle,
                        &peer_locks,
                        &health,
                        &agent_id,
                        &workspace_path,
                    ).await;
                    if ok { consecutive_errors = 0; } else { consecutive_errors += 1; }

                    // Reset interval timer after wake to avoid rapid fire
                    interval.reset();
                }
            }
        }

        ulog_info!("[heartbeat] Runner stopped for {}", self.bot_label);
    }

    /// Execute a single heartbeat cycle.
    /// Returns `true` if the heartbeat was successful (AI responded), `false` on error/skip.
    /// Uses the same ensure_sidecar flow as user messages — if the sidecar was
    /// idle-collected, it will be automatically restarted.
    ///
    /// Acquires the per-peer lock for the target session_key before calling Sidecar
    /// HTTP APIs. This serializes heartbeat with user messages on the same Sidecar,
    /// preventing imStreamCallback conflicts that would cause lost responses or
    /// double "(No response)" messages.
    async fn run_once<R: Runtime>(
        &self,
        wake: HeartbeatWake,
        router: &Arc<Mutex<SessionRouter>>,
        sidecar_manager: &ManagedSidecarManager,
        adapter: &Arc<AnyAdapter>,
        app_handle: &AppHandle<R>,
        peer_locks: &PeerLocks,
        health: &Arc<HealthManager>,
        agent_id: &str,
        _workspace_path: &str,
    ) -> bool {
        let config = self.config.read().await.clone();
        let reason = wake.reason.clone();
        let target_session_key = wake.target_session_key.clone();
        let is_high_priority = reason.is_high_priority();

        // Gate 1: Enabled check (high-priority wakes bypass — agent-level heartbeat
        // sends delegated wakes to per-channel runners that have enabled=false)
        if !config.enabled && !is_high_priority {
            ulog_debug!("[heartbeat] Skipped: disabled");
            return true; // Gate skip is not a failure
        }

        // Gate 2: Active hours (high-priority wakes skip this)
        if !is_high_priority {
            if let Some(ref active_hours) = config.active_hours {
                if !is_in_active_hours(active_hours) {
                    ulog_debug!("[heartbeat] Skipped: outside active hours");
                    return true; // Gate skip is not a failure
                }
            }
        }

        let Some(_model_work_guard) = self.model_work_gate.try_enter() else {
            ulog_debug!("[heartbeat] Skipped: channel transport is reconnecting");
            return true;
        };

        // Gate 3: Concurrent execution guard
        // Both paths do check+set in a single lock acquisition to avoid TOCTOU races.
        if is_high_priority {
            // High priority (e.g. CronComplete): poll-wait for the lock to become free
            let start = std::time::Instant::now();
            loop {
                let mut executing = self.executing.lock().await;
                if !*executing {
                    *executing = true;
                    break;
                }
                drop(executing);
                if start.elapsed() > Duration::from_secs(60) {
                    ulog_warn!(
                        "[heartbeat] High-priority wake timed out waiting for concurrent execution"
                    );
                    return false;
                }
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
        } else {
            let mut executing = self.executing.lock().await;
            if *executing {
                ulog_debug!("[heartbeat] Skipped: previous heartbeat still executing");
                return true; // Gate skip is not a failure
            }
            *executing = true;
        }

        // Resolve the peer session (even if sidecar was idle-collected).
        // Agent-level heartbeat supplies an explicit private target; that path
        // must not fallback to another historical peer if the target vanished.
        // Legacy per-bot wakes with no explicit target keep the old latest-private
        // behavior.
        let (session_key, source, source_id) = {
            let router_guard = router.lock().await;
            if let Some(ref target_key) = target_session_key {
                match router_guard.get_private_peer_session_target(target_key) {
                    Some(target) => (target.session_key, target.source, target.source_id),
                    None => {
                        ulog_warn!(
                            "[heartbeat] Explicit private target missing for {} agent={} session_key={} reason={}, skipping",
                            self.bot_label,
                            agent_id,
                            target_key,
                            reason_label(&reason),
                        );
                        *self.executing.lock().await = false;
                        return true;
                    }
                }
            } else {
                match router_guard.latest_private_peer_session_target() {
                    Some(target) => (target.session_key, target.source, target.source_id),
                    None => {
                        // No private peer sessions at all — no one has ever talked to this bot
                        ulog_debug!(
                            "[heartbeat] No private peer sessions for {}, skipping",
                            self.bot_label
                        );
                        *self.executing.lock().await = false;
                        return true; // No peers is not a failure
                    }
                }
            }
        };

        // Acquire per-peer lock BEFORE any Sidecar I/O.
        // Lock ordering: peer_lock → router_lock (same as processing loop, no deadlock).
        // This ensures heartbeat and user messages to the same Sidecar are serialized,
        // preventing imStreamCallback from being overwritten while a response is in-flight.
        let peer_lock = {
            let mut locks = peer_locks.lock().await;
            locks
                .entry(session_key.clone())
                .or_insert_with(|| Arc::new(Mutex::new(())))
                .clone()
        };
        let _peer_guard = peer_lock.lock().await;

        ulog_debug!("[heartbeat] Acquired peer lock for {}", session_key);

        if let Err(error) = super::model_commands::ensure_peer_snapshot(
            router,
            health,
            sidecar_manager,
            &session_key,
        )
        .await
        {
            ulog_warn!("[heartbeat] Session snapshot unavailable: {}", error);
            return false;
        }

        let (port, _is_new_sidecar) = match SessionRouter::ensure_sidecar(
            router, &session_key, app_handle, sidecar_manager,
        ).await {
            Ok(result) => {
                let _ = health::persist_router_active_sessions(
                    health, router, "heartbeat-ensure-sidecar",
                ).await;
                result
            }
            Err(e) => {
                ulog_warn!("[heartbeat] Failed to ensure sidecar for {}: {}", self.bot_label, e);
                *self.executing.lock().await = false;
                return false;
            }
        };

        // Touch session activity BEFORE the HTTP call.
        // ensure_sidecar sets last_active when creating a new sidecar, but NOT when
        // returning an existing healthy one. We must touch here to prevent idle collection
        // even if the heartbeat HTTP call times out (which can take up to 5.5 minutes).
        {
            let mut router_guard = router.lock().await;
            router_guard.touch_session_activity(&session_key);
        }
        let _ = health::persist_router_active_sessions(health, router, "heartbeat-touch").await;

        // Build heartbeat prompt — a FIXED template.
        // The actual checklist lives in HEARTBEAT.md in the workspace root.
        // AI reads the file itself via tool use; we don't inject file content here.
        // Cron-completion events are shipped via the `pending_cron_events` body
        // field (Rust-side truth source, see PendingCronEvent doc); legacy
        // non-cron system events still flow through the sidecar's in-memory
        // `systemEventQueue` and get drained server-side.
        let prompt = heartbeat_prompt();

        let ack_max_chars = config.ack_max_chars.unwrap_or(300);

        // Snapshot at most ONE pending cron event under the lock, then release.
        // The single-event-per-cycle rule defends against AI partial-relay: if
        // we batched 3 events into one prompt and the AI happened to relay only
        // 2, our success-clears-all logic would silently drop the third. By
        // forcing one event per heartbeat we make every push correspond to a
        // single (task_id, timestamp) ack — the AI can't accidentally drop
        // anything we've claimed to deliver. When pending has more entries,
        // the cascade self-wake at the end of run_once schedules the next one
        // immediately; n events drain in n heartbeat cycles, not n intervals.
        let pending_snapshot: Vec<PendingCronEvent> = {
            let pending = self.pending_cron_events.lock().await;
            snapshot_pending_cron_event_for_session(&pending, &session_key)
        };
        if !pending_snapshot.is_empty() {
            let total_pending = {
                let pending = self.pending_cron_events.lock().await;
                count_pending_cron_events_for_session(&pending, &session_key)
            };
            ulog_info!(
                "[heartbeat] Shipping cron event task_id={} to sidecar for session {} (1 of {} pending for this session)",
                pending_snapshot[0].task_id,
                session_key,
                total_pending
            );
        }

        // Capture the exact binding that owns this request. `session_key` is
        // stable across runtime/model rotation, so it cannot fence a delayed ACK.
        let binding = {
            let router_guard = router.lock().await;
            router_guard.peer_session_snapshot(&session_key)
        };
        let Some(binding) = binding else {
            ulog_warn!(
                "[heartbeat] Peer binding disappeared before dispatch for {}",
                session_key
            );
            *self.executing.lock().await = false;
            return false;
        };
        if binding.sidecar_port != port {
            ulog_warn!(
                "[heartbeat] Peer binding rotated before dispatch for {} (ensured_port={}, current_port={})",
                session_key,
                port,
                binding.sidecar_port
            );
            *self.executing.lock().await = false;
            return false;
        }
        let expected_session_id = binding.session_id;
        let metadata_birth_pending = binding.metadata_birth_pending;

        // Call sidecar heartbeat endpoint (peer_lock is held — no concurrent IM chat possible)
        let request = HeartbeatRequest {
            surface: None,
            primary_target: None,
            manual_texts: Vec::new(),
            prompt,
            source: source.clone(),
            source_id: source_id.clone(),
            ack_max_chars,
            is_high_priority,
            host_interaction: self.host_interaction.clone(),
            metadata_birth_pending,
            pending_cron_events: pending_snapshot.clone(),
        };

        let url = format!("http://127.0.0.1:{}/api/im/heartbeat", port);
        ulog_debug!(
            "[heartbeat] Calling {} (reason={:?})",
            url,
            reason_label(&reason)
        );

        let result = match self.http_client.post(&url).json(&request).send().await {
            Ok(resp) => {
                let status_code = resp.status();
                // Read body as text first for diagnostic logging on parse failure
                let body_text = match resp.text().await {
                    Ok(t) => t,
                    Err(e) => {
                        ulog_warn!(
                            "[heartbeat] Failed to read response body: {} (status={})",
                            e,
                            status_code
                        );
                        *self.last_error_text.lock().await =
                            Some(format!("HTTP read error: {}", e));
                        *self.executing.lock().await = false;
                        return false;
                    }
                };
                match serde_json::from_str::<HeartbeatResponse>(&body_text) {
                    Ok(r) => r,
                    Err(e) => {
                        // Log truncated body for debugging (cap at 300 chars)
                        let preview = if body_text.len() > 300 {
                            &body_text[..300]
                        } else {
                            &body_text
                        };
                        ulog_warn!(
                            "[heartbeat] Failed to parse response: {} (status={}, body={})",
                            e,
                            status_code,
                            preview
                        );
                        *self.last_error_text.lock().await =
                            Some(format!("Response parse error (status={})", status_code));
                        *self.executing.lock().await = false;
                        return false;
                    }
                }
            }
            Err(e) => {
                ulog_warn!("[heartbeat] HTTP call failed: {}", e);
                *self.last_error_text.lock().await = Some(format!("HTTP call failed: {}", e));
                *self.executing.lock().await = false;
                return false;
            }
        };

        // Match ordinary IM enqueue semantics: consume the Router-owned birth
        // authority only after SessionEngine confirms that it accepted the
        // first turn. AI relay or outbound push may still fail independently.
        if metadata_birth_pending && result.message_enqueued {
            let birth_consumed = {
                let mut router_guard = router.lock().await;
                router_guard
                    .mark_metadata_birth_consumed_if_session(&session_key, &expected_session_id)
            };
            if birth_consumed {
                let _ = health::persist_router_active_sessions(
                    health,
                    router,
                    "heartbeat-birth-consumed",
                )
                .await;
                ulog_info!(
                    "[heartbeat] Consumed metadata birth after Sidecar accepted turn for {} ({})",
                    session_key,
                    expected_session_id
                );
            } else {
                ulog_warn!(
                    "[heartbeat] Ignored metadata birth ACK for stale session {} ({})",
                    session_key,
                    expected_session_id
                );
            }
        }

        // Did this cycle successfully ack a cron event? Set inside the "content"
        // arm when push to IM succeeded AND the snapshotted event was cleared
        // from pending. Used only by the cascade-wake decision below: cascade
        // means "we just made progress, immediately try the next pending event";
        // without progress (silent/error/push fail), we fall back to the
        // normal interval tick which gives the IM platform/AI room to recover
        // instead of hot-looping. This is the natural backoff for both AI
        // dropped-relay and IM platform outage.
        let mut cron_event_acked_this_cycle = false;

        // Handle response (still under peer_lock — IM message send is safe)
        let success = match result.status.as_str() {
            "suppressed" => {
                let mut pending = self.pending_cron_events.lock().await;
                let before = pending.len();
                pending.retain(|p| {
                    !pending_snapshot.iter().any(|s| {
                        s.task_id == p.task_id
                            && s.timestamp == p.timestamp
                            && s.target_session_key == p.target_session_key
                    })
                });
                cron_event_acked_this_cycle = pending.len() < before;
                true
            }
            "silent" => {
                ulog_debug!("[heartbeat] AI responded HEARTBEAT_OK (silent)");
                true
            }
            "content" => {
                if let Some(text) = &result.text {
                    let is_cron_triggered = !pending_snapshot.is_empty();
                    let mut last_push = self.last_push_text.lock().await;

                    // Dedup is for chatty heartbeat content (e.g. HEARTBEAT.md telling
                    // the AI to keep reminding the user about the same thing). It
                    // MUST NOT apply to cron-triggered cycles: cron payloads carry a
                    // fresh task_id+timestamp every time, but the AI may produce
                    // textually-identical relays for templated daily reports. Treating
                    // dedup-hit as "delivered" would clear pending and silently drop
                    // today's report; instead, cron cycles always attempt the push
                    // and let the platform decide.
                    let dedup_hit =
                        !is_cron_triggered && last_push.as_deref() == Some(text.as_str());

                    let push_succeeded = if dedup_hit {
                        ulog_debug!("[heartbeat] Dedup suppressed (same content as last push)");
                        false
                    } else {
                        ulog_info!("[heartbeat] Pushing content to IM (len={})", text.len());
                        // Only commit to dedup AFTER the IM platform actually accepted
                        // the push. Writing `last_push` on failure turns dedup into a
                        // dead-letter — the next heartbeat carrying the same content
                        // would be silently suppressed.
                        match push_text_preferring_stream(adapter.as_ref(), &source_id, text).await
                        {
                            Ok(_) => {
                                *last_push = Some(text.clone());
                                true
                            }
                            Err(e) => {
                                ulog_warn!("[heartbeat] Failed to send IM message: {}", e);
                                false
                            }
                        }
                    };
                    drop(last_push);

                    // Cron→IM at-least-once: clear the snapshotted event from the
                    // pending vec ONLY on confirmed `push_text_preferring_stream`
                    // success. Push failure / dedup suppression / sidecar restart
                    // (which we'd never reach here) all leave pending intact, and
                    // the next heartbeat retries with the same payload until the IM
                    // platform actually accepts it (or the bot is restarted).
                    //
                    // Match by (task_id, timestamp) so concurrent appends made after
                    // our snapshot are not affected — only the specific entry we
                    // shipped to the sidecar gets cleared.
                    if is_cron_triggered {
                        if push_succeeded {
                            let mut pending = self.pending_cron_events.lock().await;
                            let before = pending.len();
                            pending.retain(|p| {
                                !pending_snapshot.iter().any(|s| {
                                    s.task_id == p.task_id
                                        && s.timestamp == p.timestamp
                                        && s.target_session_key == p.target_session_key
                                })
                            });
                            let cleared = before - pending.len();
                            if cleared > 0 {
                                cron_event_acked_this_cycle = true;
                                ulog_info!(
                                    "[heartbeat] Acked {} cron event(s); {} still pending",
                                    cleared,
                                    pending.len()
                                );
                            }
                        } else {
                            ulog_warn!(
                                "[heartbeat] Cron event task_id={} held in pending — push not confirmed",
                                pending_snapshot[0].task_id
                            );
                        }
                    }
                }
                true
            }
            "error" => {
                ulog_warn!("[heartbeat] Heartbeat returned error: {:?}", result.text);
                *self.last_error_text.lock().await = result.text.clone();
                false
            }
            other => {
                ulog_warn!("[heartbeat] Unknown status: {}", other);
                false
            }
        };

        // Release executing flag (peer_lock is dropped automatically when _peer_guard goes out of scope)
        *self.executing.lock().await = false;

        // Cascade-wake: only trigger an immediate next heartbeat if THIS cycle
        // actually made progress (acked at least one cron event) AND there is
        // another event waiting. Without the progress check we'd hot-loop on
        // persistent failure modes (AI giving silent for cron, or IM platform
        // refusing pushes), each cycle costing AI tokens or hammering the
        // platform. Falling back to the regular interval tick gives natural
        // backoff (30 min by default). Pending is durable across the wait, so
        // nothing is lost — just deferred.
        if cron_event_acked_this_cycle {
            let next_pending = {
                let pending = self.pending_cron_events.lock().await;
                pending.first().map(wake_for_pending_cron_event)
            };
            if let Some(cascade_wake) = next_pending {
                match self.self_wake_tx.try_send(cascade_wake) {
                    Ok(_) => ulog_info!("[heartbeat] Cascade-wake scheduled for next cron event"),
                    Err(mpsc::error::TrySendError::Full(wake)) => {
                        // The runner cannot await its own full queue. Wait for
                        // the next receiver slot without blocking this cycle.
                        let wake_tx = self.self_wake_tx.clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = wake_tx.send(wake).await;
                        });
                    }
                    Err(mpsc::error::TrySendError::Closed(_)) => {
                        // Receiver dropped → runner is shutting down; nothing to do.
                        ulog_debug!("[heartbeat] Cascade-wake skipped: wake channel closed");
                    }
                }
            }
        }

        success
    }
}

/// Check if current time is within the active hours window.
pub fn is_in_active_hours(hours: &ActiveHours) -> bool {
    // Parse timezone
    let tz: chrono_tz::Tz = match hours.timezone.parse() {
        Ok(tz) => tz,
        Err(_) => {
            ulog_warn!(
                "[heartbeat] Invalid timezone '{}', assuming active",
                hours.timezone
            );
            return true;
        }
    };

    let now = chrono::Utc::now().with_timezone(&tz);
    let now_minutes = now.hour() * 60 + now.minute();

    let start_minutes = parse_hhmm(&hours.start).unwrap_or(0);
    let end_minutes = parse_hhmm(&hours.end).unwrap_or(24 * 60);

    if start_minutes <= end_minutes {
        // Normal window: e.g. 09:00-22:00
        now_minutes >= start_minutes && now_minutes < end_minutes
    } else {
        // Cross-midnight window: e.g. 22:00-06:00
        now_minutes >= start_minutes || now_minutes < end_minutes
    }
}

/// Parse "HH:MM" to total minutes since midnight.
fn parse_hhmm(s: &str) -> Option<u32> {
    let parts: Vec<&str> = s.split(':').collect();
    if parts.len() != 2 {
        return None;
    }
    let h: u32 = parts[0].parse().ok()?;
    let m: u32 = parts[1].parse().ok()?;
    Some(h * 60 + m)
}

fn reason_label(reason: &WakeReason) -> &str {
    match reason {
        WakeReason::Interval => "interval",
        WakeReason::CronComplete { .. } => "cron_complete",
        WakeReason::Manual => "manual",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cron_event(task_id: &str, target_session_key: Option<&str>) -> PendingCronEvent {
        PendingCronEvent {
            target_session_key: target_session_key.map(|s| s.to_string()),
            event: "cron_complete".to_string(),
            task_id: task_id.to_string(),
            content: format!("content {task_id}"),
            timestamp: 1,
            from_session_id: None,
            from_label: None,
        }
    }

    // dirs::home_dir() follows HOME on Unix. Spawn an isolated child so other
    // tests in the same process can never see these Agent/Project fixtures.
    #[cfg(unix)]
    #[test]
    fn zero_im_primary_dispatch_and_archive() {
        let home = tempfile::tempdir().unwrap();
        let output = crate::process_cmd::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "im::heartbeat::tests::zero_im_primary_dispatch_and_archive_child",
                "--nocapture",
            ])
            .env("HOME", home.path())
            .env("MYAGENTS_HEARTBEAT_TEST_HOME", home.path())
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
    async fn zero_im_primary_dispatch_and_archive_child() {
        use super::super::{
            commands::cmd_reconcile_agent_heartbeat,
            config_store::{reconcile_agent_heartbeat_runner, wake_primary_agent},
            ManagedAgents,
        };
        use axum::{
            routing::{get, post},
            Json, Router,
        };
        use serde_json::{json, Value};
        let Some(home) = std::env::var_os("MYAGENTS_HEARTBEAT_TEST_HOME") else {
            return;
        };
        let dir = std::path::PathBuf::from(home);
        assert_eq!(dirs::home_dir().unwrap(), dir);
        let data = dir.join(".myagents");
        std::fs::create_dir_all(&data).unwrap();
        let config = json!({
            "agentChannelIndependenceMigrationV1":true,
            "agents":[{"id":"a","name":"Personal","enabled":true,"primarySessionId":"s","channels":[]}]
        });
        std::fs::write(data.join("config.json"), config.to_string()).unwrap();
        let mut projects = json!([{"id":"p","agentId":"a","path":dir}]);
        std::fs::write(data.join("projects.json"), projects.to_string()).unwrap();
        let app = tauri::test::mock_app();
        app.manage(ManagedAgents::default());
        app.manage(ManagedSidecarManager::default());
        let state = app.state::<ManagedAgents>();
        reconcile_agent_heartbeat_runner(app.handle(), "a").await;
        let first = state.lock().await["a"].heartbeat_wake_tx.clone().unwrap();
        assert!(wake_primary_agent(&state, "a", Some("former-team"), Some("stale".into())).await.unwrap().is_err());
        reconcile_agent_heartbeat_runner(app.handle(), "a").await;
        assert!(first.same_channel(state.lock().await["a"].heartbeat_wake_tx.as_ref().unwrap()));

        // An offline channel can have a durable binding but no health snapshot.
        // A visibility change must not re-derive bindings from that empty state.
        let mut offline = config.clone();
        offline["agents"][0]["channels"] = json!([{"id":"offline","type":"telegram","enabled":false}]);
        offline["agents"][0]["primaryImAutoBindState"] = json!("consumed");
        offline["agents"][0]["primarySessionImBindings"] = json!([{
            "channelId":"offline", "sessionKey":"agent:a:telegram:private:peer", "sourceId":"peer"
        }]);
        std::fs::write(data.join("config.json"), offline.to_string()).unwrap();
        projects[0]["hidden"] = json!(true);
        std::fs::write(data.join("projects.json"), projects.to_string()).unwrap();
        assert!(!super::super::primary_session::allows_primary_heartbeat("a", "s"));
        assert!(wake_primary_agent(&state, "a", None, None).await.unwrap().is_err());
        for _ in 0..2 {
            cmd_reconcile_agent_heartbeat(app.handle().clone(), "a".into()).await;
            assert!(!state.lock().await.contains_key("a"));
        }
        tokio::time::timeout(Duration::from_secs(2), first.closed()).await.unwrap();
        projects[0]["hidden"] = json!(false);
        std::fs::write(data.join("projects.json"), projects.to_string()).unwrap();
        cmd_reconcile_agent_heartbeat(app.handle().clone(), "a".into()).await;
        let restored = state.lock().await["a"].heartbeat_wake_tx.clone().unwrap();
        assert!(!first.same_channel(&restored));
        cmd_reconcile_agent_heartbeat(app.handle().clone(), "a".into()).await;
        assert!(restored.same_channel(state.lock().await["a"].heartbeat_wake_tx.as_ref().unwrap()));
        let saved: Value = serde_json::from_slice(&std::fs::read(data.join("config.json")).unwrap()).unwrap();
        assert_eq!(saved["agents"][0]["primarySessionImBindings"], offline["agents"][0]["primarySessionImBindings"]);
        std::fs::write(data.join("config.json"), config.to_string()).unwrap();

        crate::session_index::seed(
            &data,
            &json!([
                {"id":"s", "agentDir": dir, "projectId":"p","runtime":"builtin","configSnapshotAt":"2026-01-01" }
            ]),
        );
        let (sent, mut received) = mpsc::channel(1);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        use crate::sidecar::SidecarOwner;
        let sidecars = app.state::<ManagedSidecarManager>();
        let tab = SidecarOwner::Tab("desktop-tab".into());
        let heartbeat_owner = SidecarOwner::Agent("primary-hb:a".into());
        sidecars
            .lock()
            .unwrap()
            .insert_test_ready_frontend_sidecar("s", port, tab.clone());
        let finish = Arc::new(tokio::sync::Notify::new());
        let finish_reply = finish.clone();
        let server = Router::new()
            .route("/health", get(|| async { "ok" }))
            .route(
                "/api/im/heartbeat",
                post(move |Json(payload): Json<Value>| {
                    let sent = sent.clone();
                    let finish = finish_reply.clone();
                    async move {
                        sent.send(payload).await.unwrap();
                        finish.notified().await;
                        Json(json!({"status":"silent", "reason":"heartbeat_ok"}))
                    }
                }),
            );
        let serving = tauri::async_runtime::spawn(async move {
            axum::serve(listener, server).await.unwrap();
        });
        assert!(wake_primary_agent(&state, "a", None, Some("manual".into()))
            .await
            .unwrap()
            .is_ok());
        let body = tokio::time::timeout(Duration::from_secs(5), received.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(body["surface"], "primary-desktop");
        assert_eq!(body["source"], "desktop");
        assert_eq!(body["metadataBirthPending"], false);
        assert_eq!(body["manualTexts"], json!(["manual"]));
        assert_eq!(body["primaryTarget"]["agentId"], "a");
        assert_eq!(body["primaryTarget"]["sessionId"], "s");
        assert!(body["primaryTarget"]["generation"].as_u64().is_some_and(|generation|
            sidecars.lock().unwrap().is_live("s", generation)));
        assert!(super::super::primary_session::allows_primary_heartbeat("a", "s"));
        assert!(sidecars
            .lock()
            .unwrap()
            .session_has_exact_owner("s", &heartbeat_owner));
        projects[0]["archivedAt"] = json!("2026-01-01");
        std::fs::write(data.join("projects.json"), projects.to_string()).unwrap();
        assert!(!super::super::primary_session::allows_primary_heartbeat("a", "s"));
        reconcile_agent_heartbeat_runner(app.handle(), "a").await;
        assert!(!state.lock().await.contains_key("a"));
        tokio::time::timeout(Duration::from_secs(2), restored.closed())
            .await
            .unwrap();
        assert!(wake_primary_agent(&state, "a", None, None)
            .await
            .unwrap()
            .is_err());
        let _settled =
            tokio::time::timeout(Duration::from_secs(3), PRIMARY_EXECUTING.acquire(&["a"]))
                .await
                .unwrap();
        assert!(!sidecars
            .lock()
            .unwrap()
            .session_has_exact_owner("s", &heartbeat_owner));
        assert!(sidecars.lock().unwrap().session_has_exact_owner("s", &tab));
        finish.notify_one();
        serving.abort();

        // No bot, Agent master off. Team AI uses the child gate after migration.
        projects[0]["archivedAt"] = Value::Null;
        projects[0]["purpose"] = json!("team-ai");
        std::fs::write(data.join("projects.json"), projects.to_string()).unwrap();
        let mut team = config.clone();
        team["agents"][0]["enabled"] = json!(false);
        team["agents"][0]["teamPrimary"] = json!(true);
        team["agents"][0]["heartbeat"] = json!({"enabled":true,"intervalMinutes":47});
        std::fs::write(data.join("config.json"), team.to_string()).unwrap();
        super::super::primary_session::reconcile_agent_mode(app.handle(), "a").await.unwrap();
        let migrated = super::super::primary_session::read_agent("a").unwrap();
        assert!(migrated.team_heartbeat_independent);
        assert!(!migrated.heartbeat.unwrap().enabled);
        team["agents"][0]["teamHeartbeatIndependent"] = json!(true);
        std::fs::write(data.join("config.json"), team.to_string()).unwrap();
        super::super::primary_session::reconcile_agent_mode(app.handle(), "a").await.unwrap();
        reconcile_agent_heartbeat_runner(app.handle(), "a").await;
        assert!(super::super::primary_session::allows_primary_heartbeat("a", "s"));
        assert!(wake_primary_agent(&state, "a", None, Some("member".into())).await.unwrap().is_err());
        assert!(wake_primary_agent(&state, "a", Some("previous"), None).await.unwrap().is_err());
        assert!(wake_primary_agent(&state, "a", Some("s"), None).await.unwrap().is_ok());
        projects[0]["hidden"] = json!(true);
        std::fs::write(data.join("projects.json"), projects.to_string()).unwrap();
        reconcile_agent_heartbeat_runner(app.handle(), "a").await;
        assert!(!state.lock().await.contains_key("a"));
    }

    #[test]
    fn coalesced_team_wakes_do_not_follow_a_rotation() {
        let old = || ManualPrimaryWake {team_session:Some("old".into()), text:Some("private".into())};
        assert!(manual_texts_for(vec![old()], "new", true).is_none());
        assert!(manual_texts_for(vec![old()], "personal", false).is_none());
        let personal = ManualPrimaryWake {team_session:None, text:Some("personal".into())};
        assert!(manual_texts_for(vec![personal], "new", true).is_none());
        let new = ManualPrimaryWake {team_session:Some("new".into()), text:Some("current".into())};
        assert_eq!(manual_texts_for(vec![old(), new], "new", true).unwrap(), ["current"]);
        let blank = ManualPrimaryWake {team_session:Some("new".into()), text:None};
        assert_eq!(manual_texts_for(vec![blank], "new", true), Some(vec![]));
    }

    #[test]
    fn snapshot_pending_cron_event_respects_target_session_key() {
        let pending = vec![
            cron_event("task-a", Some("im:feishu:private:a")),
            cron_event("task-b", Some("im:feishu:private:b")),
        ];

        let snapshot = snapshot_pending_cron_event_for_session(&pending, "im:feishu:private:b");

        assert_eq!(snapshot.len(), 1);
        assert_eq!(snapshot[0].task_id, "task-b");
    }

    #[test]
    fn snapshot_pending_cron_event_keeps_legacy_unbound_events_eligible() {
        let pending = vec![cron_event("legacy", None)];

        let snapshot = snapshot_pending_cron_event_for_session(&pending, "im:feishu:private:any");

        assert_eq!(snapshot.len(), 1);
        assert_eq!(snapshot[0].task_id, "legacy");
    }

    #[test]
    fn session_count_excludes_other_private_peers() {
        let pending = vec![
            cron_event("task-a", Some("im:feishu:private:a")),
            cron_event("task-b", Some("im:feishu:private:b")),
            cron_event("legacy", None),
        ];

        assert_eq!(
            count_pending_cron_events_for_session(&pending, "im:feishu:private:a"),
            2,
        );
        assert_eq!(
            count_pending_cron_events_for_session(&pending, "im:feishu:private:b"),
            2,
        );
    }

    #[test]
    fn next_pending_cron_wake_switches_private_target() {
        let event = cron_event("task-b", Some("im:feishu:private:b"));

        let wake = wake_for_pending_cron_event(&event);

        assert!(wake.is_high_priority());
        assert_eq!(
            wake.target_session_key.as_deref(),
            Some("im:feishu:private:b")
        );
        assert!(matches!(
            wake.reason,
            WakeReason::CronComplete { task_id, .. } if task_id == "task-b"
        ));
    }

    #[test]
    fn heartbeat_request_serializes_metadata_birth_authority() {
        let request = HeartbeatRequest {
            surface: None,
            primary_target: None,
            manual_texts: Vec::new(),
            prompt: "heartbeat".to_string(),
            source: "feishu_private".to_string(),
            source_id: "peer-1".to_string(),
            ack_max_chars: 300,
            is_high_priority: true,
            host_interaction: HostInteractionCapability::none(),
            metadata_birth_pending: true,
            pending_cron_events: Vec::new(),
        };

        let payload = serde_json::to_value(request).expect("heartbeat request should serialize");

        assert_eq!(payload["metadataBirthPending"].as_bool(), Some(true));
    }

    #[test]
    fn heartbeat_response_deserializes_enqueue_ack_with_safe_default() {
        let accepted: HeartbeatResponse = serde_json::from_value(serde_json::json!({
            "status": "error",
            "messageEnqueued": true,
        }))
        .expect("heartbeat response with enqueue ack should deserialize");
        let legacy: HeartbeatResponse = serde_json::from_value(serde_json::json!({
            "status": "silent",
        }))
        .expect("legacy heartbeat response should deserialize");

        assert!(accepted.message_enqueued);
        assert!(!legacy.message_enqueued);
    }
}
