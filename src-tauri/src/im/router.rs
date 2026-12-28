// Session Router — maps IM peers to Sidecar instances
// Handles: peer→Sidecar mapping, crash recovery, idle session collection, and HTTP client factory.
//
// Concurrency model:
//   Global semaphore + per-peer locks live OUTSIDE the router (in the processing loop).
//   The router lock is only held briefly for data operations (ensure_sidecar, record_response).
//   SSE streaming to Sidecars happens WITHOUT the router lock, enabling true per-peer parallelism.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::{ulog_info, ulog_warn};
use reqwest::Client;
use tauri::{AppHandle, Runtime};
use tokio::sync::Mutex;

use crate::sidecar::{
    ensure_session_sidecar_with_runtime_identity_override_lifecycle, release_session_sidecar,
    ManagedSidecarManager, SidecarOwner,
};

use super::types::{ImMessage, ImPlatform, ImSourceType, PeerSession};

/// Max concurrent AI requests across all peers
pub const GLOBAL_CONCURRENCY: usize = 8;
/// Idle session timeout (30 minutes)
const IDLE_TIMEOUT_SECS: u64 = 1800;
/// Max Sidecar restart attempts (reserved for future reconnect logic)
#[allow(dead_code)]
const MAX_RESTART_ATTEMPTS: u32 = 5;
/// Initial restart backoff (seconds)
#[allow(dead_code)]
const INITIAL_RESTART_BACKOFF_SECS: u64 = 1;
/// Max restart backoff (seconds)
#[allow(dead_code)]
const MAX_RESTART_BACKOFF_SECS: u64 = 30;
/// HTTP timeout for Sidecar API calls
const SIDECAR_HTTP_TIMEOUT_SECS: u64 = 300;

fn short_id(s: &str) -> String {
    s.chars().take(8).collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PeerMetadataDisposition {
    Indexed,
    BirthPending,
    RotateStale,
}

/// A source Session may be frozen only when SessionStore currently owns its
/// metadata. Missing birth-pending and stale Router bindings have no durable
/// source to preserve and must be replaced without resurrecting the old ID.
pub(crate) fn peer_binding_source_requires_freeze(
    disposition: Option<PeerMetadataDisposition>,
) -> bool {
    matches!(disposition, Some(PeerMetadataDisposition::Indexed))
}

fn reconcile_peer_metadata(
    restored_metadata_birth_pending: bool,
    restored_metadata_indexed: bool,
    indexed: bool,
) -> PeerMetadataDisposition {
    if indexed {
        return PeerMetadataDisposition::Indexed;
    }
    if restored_metadata_birth_pending && !restored_metadata_indexed {
        return PeerMetadataDisposition::BirthPending;
    }
    PeerMetadataDisposition::RotateStale
}

/// Result of Phase 1 of ensure_sidecar: either the sidecar is healthy, or we need to create one.
pub enum EnsureSidecarPrep {
    /// Existing sidecar is healthy — return immediately with port.
    Healthy(u16),
    /// Need to create/restart sidecar — extracted info for Phase 2.
    NeedCreate(EnsureSidecarInfo),
    WorkspaceUnavailable(String),
}

/// Info extracted from router state needed to create a sidecar (Phase 2).
/// Cloned out so the router lock can be released during the blocking create.
#[derive(Clone)]
pub struct EnsureSidecarInfo {
    pub session_key: String,
    pub(crate) channel_id: Option<String>,
    pub session_id: String,
    pub workspace: PathBuf,
    pub(crate) workspace_snapshot: Option<crate::session_metadata::SessionWorkspace>,
    pub prev_count: u32,
    pub metadata_birth_pending: bool,
    pub metadata_indexed: bool,
    pub runtime_override: Option<String>,
    pub runtime_source_override: Option<String>,
}

/// Transient proof for one peer binding mutation. It is never persisted as a
/// second state owner: the Router remains authoritative, while this snapshot
/// only permits exact rollback if the durable projection fails.
#[derive(Debug, Clone)]
pub struct PeerBindingTransition {
    session_key: String,
    prior: Option<PeerSession>,
    target_session_id: String,
}

impl PeerBindingTransition {
    pub fn old_session_id(&self) -> Option<&str> {
        self.prior.as_ref().map(|peer| peer.session_id.as_str())
    }

    pub fn target_session_id(&self) -> &str {
        &self.target_session_id
    }
}

/// Error from Sidecar routing — distinguishes rejection from unknown admission.
#[derive(Debug)]
pub enum RouteError {
    /// Sidecar setup failed (ensure_sidecar error)
    Setup(String),
    /// HTTP request or response decoding failed; execution may already be admitted.
    Unavailable(String),
    /// Sidecar returned non-success HTTP status
    Response(u16, String),
}

impl RouteError {
    pub fn admission_is_unknown(&self) -> bool {
        // A server error may follow runtime admission (for example, metadata
        // persistence fails). Only the producer registry can settle that input.
        matches!(self, Self::Unavailable(_) | Self::Response(500..=599, _))
    }
}

impl std::fmt::Display for RouteError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Setup(e) => write!(f, "{}", e),
            Self::Unavailable(e) => write!(f, "Sidecar unavailable: {}", e),
            Self::Response(status, body) => write!(f, "Sidecar returned {}: {}", status, body),
        }
    }
}

pub struct SessionRouter {
    peer_sessions: HashMap<String, PeerSession>,
    peer_history: HashMap<String, super::types::PeerSessionHistory>,
    default_workspace: PathBuf,
    http_client: Client,
    /// Agent ID (if this router belongs to an Agent channel). None for legacy IM bots.
    agent_id: Option<String>,
    /// Owning Agent Channel ID; locates Channel-owned config such as Team AI peer profiles.
    channel_id: Option<String>,
}

/// Private peer target selected for heartbeat/cron delivery.
#[derive(Debug, Clone)]
pub struct HeartbeatPeerTarget {
    pub session_key: String,
    pub source: String,
    pub source_id: String,
    pub last_active: Instant,
}

/// Create an HTTP client configured for local Sidecar communication.
pub fn create_sidecar_http_client() -> Client {
    crate::local_http::json_client(Duration::from_secs(SIDECAR_HTTP_TIMEOUT_SECS))
}

/// HTTP client for SSE streaming (read_timeout as idle timeout, not overall timeout).
/// No overall timeout — the stream stays open until the turn completes.
/// read_timeout acts as idle timeout: if no bytes arrive within 300s, the connection drops.
/// Heartbeat from Sidecar is 15s; 300s margin covers cold-start SDK initialization.
pub fn create_sidecar_stream_client() -> Client {
    crate::local_http::sse_client()
}

impl SessionRouter {
    pub fn new(default_workspace: PathBuf) -> Self {
        Self {
            peer_sessions: HashMap::new(),
            peer_history: HashMap::new(),
            default_workspace,
            http_client: create_sidecar_http_client(),
            agent_id: None,
            channel_id: None,
        }
    }

    /// Create a router for an Agent channel (uses `agent:` session key format).
    pub fn new_for_agent(default_workspace: PathBuf, agent_id: String) -> Self {
        Self {
            peer_sessions: HashMap::new(),
            peer_history: HashMap::new(),
            default_workspace,
            http_client: create_sidecar_http_client(),
            agent_id: Some(agent_id),
            channel_id: None,
        }
    }

    /// Attach the Agent Channel this router serves.
    pub(crate) fn sidecar_owner(&self, key: &str) -> SidecarOwner {
        super::channel_sidecar_owner(self.channel_id.as_deref(), key)
    }

    pub fn with_channel_id(mut self, channel_id: String) -> Self {
        self.channel_id = Some(channel_id);
        self
    }

    /// `(agentId, channelId)` for an Agent Channel router.
    pub fn channel_owner(&self) -> Option<(&str, &str)> {
        Some((self.agent_id.as_deref()?, self.channel_id.as_deref()?))
    }

    /// Generate session key from IM message.
    /// If agent_id is set, uses new format: agent:{agentId}:{channelType}:{type}:{id}
    /// Otherwise falls back to legacy: im:{platform}:{type}:{id}
    pub fn session_key(&self, msg: &ImMessage) -> String {
        self.session_key_for_peer(&msg.platform, &msg.source_type, &msg.chat_id)
    }

    /// The same identity function serves inbound messages and internal handoffs.
    pub(crate) fn session_key_for_peer(
        &self,
        platform: &ImPlatform,
        source_type: &ImSourceType,
        id: &str,
    ) -> String {
        let source = match source_type {
            ImSourceType::Private => "private",
            ImSourceType::Group => "group",
        };
        match &self.agent_id {
            Some(agent) => format!("agent:{agent}:{platform}:{source}:{id}"),
            None => format!("im:{platform}:{source}:{id}"),
        }
    }

    /// Startup-only repair, before any peer fences or Sidecar owners exist.
    /// Known install-ID aliases become the registered protocol key. A real
    /// inbound binding wins over its historical handoff alias; Sessions and
    /// transcripts are never deleted or merged. Validate the whole set first.
    pub(crate) fn reconcile_protocol_bindings(
        &mut self,
        configured: &ImPlatform,
        registered: &ImPlatform,
    ) -> Result<usize, String> {
        let mut moves = Vec::new();
        for peer in self.peer_sessions.values() {
            let source_id = super::channel_messaging::inbound_peer_id(registered, &peer.source_id);
            let canonical = self.session_key_for_peer(registered, &peer.source_type, &source_id);
            if peer.session_key == canonical {
                continue;
            }
            let alias = self.session_key_for_peer(configured, &peer.source_type, &peer.source_id);
            let prefixed =
                self.session_key_for_peer(registered, &peer.source_type, &peer.source_id);
            if (peer.session_key != alias && peer.session_key != prefixed) || peer.sidecar_port != 0
            {
                return Err(format!(
                    "Cannot reconcile Channel binding {}; unexpected protocol or active owner",
                    peer.session_key
                ));
            }
            moves.push((peer.session_key.clone(), canonical, source_id));
        }
        // Without an inbound key, two different alias Sessions have no
        // authoritative winner. Do not let HashMap iteration decide.
        for (_, canonical, _) in &moves {
            if !self.peer_sessions.contains_key(canonical)
                && moves.iter().filter(|(_, key, _)| key == canonical).count() > 1
            {
                return Err(format!(
                    "Ambiguous historical Channel bindings for {canonical}"
                ));
            }
        }
        let count = moves.len();
        for (alias, canonical, source_id) in moves {
            let mut peer = self
                .peer_sessions
                .remove(&alias)
                .expect("validated binding");
            peer.session_key = canonical.clone();
            peer.source_id = source_id;
            match self.peer_sessions.entry(canonical.clone()) {
                std::collections::hash_map::Entry::Vacant(entry) => {
                    entry.insert(peer);
                }
                std::collections::hash_map::Entry::Occupied(entry) => {
                    ulog_info!("[im-router] Detached duplicate binding {} (Session {}); keeping {} (Session {}). History retained.", alias, peer.session_id, canonical, entry.get().session_id);
                }
            }
        }
        Ok(count)
    }

    fn display_name_from_message(msg: &ImMessage) -> Option<String> {
        match msg.source_type {
            ImSourceType::Private => msg
                .sender_name
                .as_ref()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .or_else(|| Some(msg.sender_id.clone())),
            ImSourceType::Group => msg
                .hint_group_name
                .as_ref()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .or_else(|| Some(msg.chat_id.clone())),
        }
    }

    /// Update human-readable peer metadata from the latest inbound message.
    /// Routing remains keyed by `session_key`; these fields only make status
    /// snapshots explicit enough for desktop handover UI to target a specific
    /// private/group chat instead of the whole channel.
    pub fn update_peer_metadata_from_message(&mut self, session_key: &str, msg: &ImMessage) {
        if let Some(ps) = self.peer_sessions.get_mut(session_key) {
            let candidate = Self::display_name_from_message(msg);
            let peer_id = if msg.source_type == ImSourceType::Group {
                &msg.chat_id
            } else {
                &msg.sender_id
            };
            if ps.source_display_name.is_none()
                || candidate.as_ref().is_some_and(|name| name != peer_id)
            {
                ps.source_display_name = candidate;
            }
            ps.last_sender_name = msg
                .sender_name
                .as_ref()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string());
            // Preserve the observed sender↔chat relationship in existing health
            // history. Native Feishu's open_id is not its p2p chat_id.
            let entry = self.peer_history.entry(session_key.to_string()).or_insert_with(|| {
                super::types::PeerSessionHistory {
                    session_key: session_key.to_string(),
                    source_type: ps.source_type.clone(),
                    source_id: ps.source_id.clone(),
                    source_display_name: ps.source_display_name.clone(),
                    user_id: None,
                    user_username: None,
                    workspace_path: ps.workspace_path.display().to_string(),
                    session_ids: Vec::new(),
                    last_active: None,
                }
            });
            if msg.source_type == ImSourceType::Private {
                entry.last_active = entry.last_active.max(Some(msg.timestamp));
                entry.user_id = Some(msg.sender_id.clone());
                entry.user_username = if msg.platform == ImPlatform::Telegram {
                    msg.source_metadata.sender_username.clone()
                } else { None };
            }
        }
    }

    /// Ensure under the caller's per-peer fence, releasing the router mutex
    /// during process startup. Recovery calls back into channel-context lookup,
    /// which must be able to read this same router before readiness can complete.
    pub async fn ensure_sidecar<R: Runtime>(
        router: &Arc<Mutex<Self>>,
        session_key: &str,
        app_handle: &AppHandle<R>,
        manager: &ManagedSidecarManager,
    ) -> Result<(u16, bool), String> {
        let prep = router
            .lock()
            .await
            .prepare_ensure_sidecar(session_key, manager)
            .await;
        Self::complete_ensure_sidecar(router, session_key, prep, |info| {
            Self::create_sidecar_blocking(info, app_handle, manager)
        })
        .await
    }

    async fn complete_ensure_sidecar<F, Fut>(
        router: &Arc<Mutex<Self>>,
        session_key: &str,
        prep: EnsureSidecarPrep,
        create: F,
    ) -> Result<(u16, bool), String>
    where
        F: FnOnce(EnsureSidecarInfo) -> Fut,
        Fut: std::future::Future<Output = Result<(u16, bool), String>>,
    {
        match prep {
            EnsureSidecarPrep::Healthy(port) => Ok((port, false)),
            EnsureSidecarPrep::WorkspaceUnavailable(error) => Err(error),
            EnsureSidecarPrep::NeedCreate(info) => {
                let (port, is_new) = create(info.clone()).await?;
                router
                    .lock()
                    .await
                    .commit_ensure_sidecar(session_key, &info, port);
                Ok((port, is_new))
            }
        }
    }

    // ---- Split ensure_sidecar into 3 phases for lock-free blocking ----

    /// Phase 1: Check if sidecar is healthy, or extract info needed to create one.
    /// If unhealthy, zeros `sidecar_port` to prevent idle-collector from killing
    /// the sidecar that Phase 2 will create (TOCTOU guard).
    /// Holds the lock briefly (health check ~4.5s worst case).
    pub async fn prepare_ensure_sidecar(
        &mut self,
        session_key: &str,
        manager: &ManagedSidecarManager,
    ) -> EnsureSidecarPrep {
        if let Some(session_id) = self
            .peer_sessions
            .get(session_key)
            .map(|peer| peer.session_id.clone())
        {
            let _lifecycle = crate::sidecar::acquire_session_lifecycle(&[&session_id]).await;
            let has_live_owner = manager
                .lock()
                .is_ok_and(|state| state.session_has_owners(&session_id));
            match crate::sidecar::has_persisted_session_owner(&session_id).await {
                Ok(false) if !has_live_owner => {
                    if let Err(error) = self
                        .reconcile_peer_session_metadata_before_use(session_key, manager)
                        .await
                    {
                        return EnsureSidecarPrep::WorkspaceUnavailable(error);
                    }
                }
                Ok(_) => {}
                Err(error) => ulog_warn!(
                    "[im-router] Skipping Session identity reconciliation for {}: {}",
                    session_id,
                    error
                ),
            }
        }

        // Check existing peer session
        if let Some(ps) = self.peer_sessions.get(session_key) {
            if ps.sidecar_port > 0 {
                if self.check_sidecar_health(ps.sidecar_port).await {
                    return EnsureSidecarPrep::Healthy(ps.sidecar_port);
                }
                ulog_warn!(
                    "[im-router] Sidecar on port {} unhealthy for {}",
                    ps.sidecar_port,
                    session_key
                );
            }
        }
        // Zero the port BEFORE releasing the lock. This prevents idle-collector
        // from calling release_session_sidecar on a sidecar that Phase 2 is about
        // to create (idle-collector skips entries with port=0).
        if let Some(ps) = self.peer_sessions.get_mut(session_key) {
            ps.sidecar_port = 0;
        }

        let peer_session = self.peer_sessions.get(session_key);
        let prev_count = peer_session.map(|ps| ps.message_count).unwrap_or(0);
        let metadata_birth_pending = peer_session
            .map(|ps| ps.metadata_birth_pending)
            .unwrap_or(true);
        let metadata_indexed = peer_session.map(|ps| ps.metadata_indexed).unwrap_or(false);

        let workspace_snapshot = if !metadata_indexed {
            match self.workspace_snapshot_for_new_session() {
                Ok(snapshot) => snapshot,
                Err(error) => return EnsureSidecarPrep::WorkspaceUnavailable(error),
            }
        } else {
            None
        };
        let workspace = workspace_snapshot.as_ref().map(|snapshot| PathBuf::from(&snapshot.agent_dir))
            .or_else(|| peer_session.map(|peer| peer.workspace_path.clone()))
            .unwrap_or_else(|| self.default_workspace.clone());

        let session_id = self
            .peer_sessions
            .get(session_key)
            .map(|ps| ps.session_id.clone())
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());

        EnsureSidecarPrep::NeedCreate(EnsureSidecarInfo {
            session_key: session_key.to_string(),
            channel_id: self.channel_id.clone(),
            session_id,
            workspace,
            workspace_snapshot,
            prev_count,
            metadata_birth_pending,
            metadata_indexed,
            runtime_override: None,
            runtime_source_override: None,
        })
    }

    pub(crate) fn classify_peer_session_metadata_for_binding_rotation_with_lookup<F>(
        &self,
        session_key: &str,
        metadata_exists: F,
    ) -> Result<Option<PeerMetadataDisposition>, String>
    where
        F: FnOnce(&str) -> Result<bool, String>,
    {
        let Some(peer) = self.peer_sessions.get(session_key) else {
            return Ok(None);
        };
        let indexed = metadata_exists(&peer.session_id)?;
        Ok(Some(reconcile_peer_metadata(
            peer.metadata_birth_pending,
            peer.metadata_indexed,
            indexed,
        )))
    }

    /// Classify the source binding against SessionStore without mutating the
    /// Router or Sidecar owners. Binding rotations need this read before freeze
    /// while preserving their exact stage/persist/release rollback boundary.
    pub(crate) fn classify_peer_session_metadata_for_binding_rotation(
        &self,
        session_key: &str,
    ) -> Result<Option<PeerMetadataDisposition>, String> {
        self.classify_peer_session_metadata_for_binding_rotation_with_lookup(
            session_key,
            crate::session_index::exists,
        )
    }

    async fn reconcile_peer_session_metadata_before_use(
        &mut self,
        session_key: &str,
        manager: &ManagedSidecarManager,
    ) -> Result<(), String> {
        let Some(snapshot) = self.peer_sessions.get(session_key) else {
            return Ok(());
        };

        let disposition = self
            .classify_peer_session_metadata_for_binding_rotation(session_key)?
            .expect("peer binding exists after snapshot lookup");

        match disposition {
            PeerMetadataDisposition::Indexed => {
                if let Some(ps) = self.peer_sessions.get_mut(session_key) {
                    ps.metadata_birth_pending = false;
                    ps.metadata_indexed = true;
                }
            }
            PeerMetadataDisposition::BirthPending => {
                if let Some(ps) = self.peer_sessions.get_mut(session_key) {
                    ps.metadata_birth_pending = true;
                    ps.metadata_indexed = false;
                }
            }
            PeerMetadataDisposition::RotateStale => {
                let old_session_id = snapshot.session_id.clone();
                let new_session_id = uuid::Uuid::new_v4().to_string();
                let owner = self.sidecar_owner(session_key);
                if let Err(e) = release_session_sidecar(manager, &old_session_id, &owner).await {
                    ulog_warn!(
                        "[im-router] Failed to release stale unindexed peer session {} for {}: {}",
                        short_id(&old_session_id),
                        session_key,
                        e
                    );
                }
                if let Some(ps) = self.peer_sessions.get_mut(session_key) {
                    ps.session_id = new_session_id.clone();
                    ps.sidecar_port = 0;
                    ps.message_count = 0;
                    ps.metadata_birth_pending = true;
                    ps.metadata_indexed = false;
                    ps.last_active = Instant::now();
                }
                ulog_info!(
                    "[im-router] Rotated stale unindexed peer session before use: {} -> {} (session_key={})",
                    short_id(&old_session_id),
                    short_id(&new_session_id),
                    session_key
                );
            }
        }
        Ok(())
    }

    /// Phase 2: Create the sidecar (blocking, up to 5 minutes). Does NOT hold the router lock.
    /// This is a static method — callers invoke it after releasing the lock.
    ///
    /// Returns `(port, is_new)`. `is_new` is the AUTHORITATIVE value from
    /// `ensure_session_sidecar` (decided inside the manager lock): false when the
    /// manager reused an already-healthy Sidecar (adding only the Agent owner),
    /// true when it spawned one. Execution configuration remains Session-owned.
    pub async fn create_sidecar_blocking<R: Runtime>(
        info: EnsureSidecarInfo,
        app_handle: &AppHandle<R>,
        manager: &ManagedSidecarManager,
    ) -> Result<(u16, bool), String> {
        let owner = super::channel_sidecar_owner(info.channel_id.as_deref(), &info.session_key);
        let app_clone = app_handle.clone();
        let manager_clone = Arc::clone(manager);
        let sid = info.session_id.clone();
        let ws = info.workspace.clone();
        let runtime_override = info.runtime_override.clone();
        let runtime_source_override = info.runtime_source_override.clone();

        let result = ensure_session_sidecar_with_runtime_identity_override_lifecycle(
            app_clone,
            manager_clone,
            sid,
            ws,
            owner,
            runtime_override,
            runtime_source_override,
            info.workspace_snapshot.clone(),
        )
        .await
        .map_err(|e| format!("Failed to ensure Sidecar: {}", e))?;

        ulog_info!(
            "[im-router] Sidecar ready for {} on port {} (workspace={}, is_new={})",
            info.session_key,
            result.port,
            info.workspace.display(),
            result.is_new,
        );

        Ok((result.port, result.is_new))
    }

    /// Phase 3: Write the new sidecar port back into the peer session map.
    /// Holds the lock briefly.
    pub fn commit_ensure_sidecar(
        &mut self,
        session_key: &str,
        info: &EnsureSidecarInfo,
        port: u16,
    ) {
        let (source_type, source_id) = parse_session_key(session_key);
        self.peer_sessions.insert(
            session_key.to_string(),
            PeerSession {
                session_key: session_key.to_string(),
                session_id: info.session_id.clone(),
                sidecar_port: port,
                workspace_path: info.workspace.clone(),
                source_type,
                source_id,
                source_display_name: None,
                last_sender_name: None,
                message_count: info.prev_count,
                metadata_birth_pending: info.metadata_birth_pending,
                metadata_indexed: info.metadata_indexed,
                last_active: Instant::now(),
            },
        );
    }

    /// Get a reference to a peer session by session_key.
    pub fn default_workspace_path(&self) -> PathBuf {
        self.default_workspace.clone()
    }

    pub fn get_peer_session(&self, session_key: &str) -> Option<&PeerSession> {
        self.peer_sessions.get(session_key)
    }

    /// Record a successful response only for the binding that admitted the
    /// turn. `/new` may rotate this stable peer key while A is still finishing;
    /// that stale terminal must not materialize or increment the pending B.
    pub fn record_response_if_bound(
        &mut self,
        session_key: &str,
        admitted_session_id: &str,
    ) -> bool {
        let Some(peer) = self.peer_sessions.get_mut(session_key) else {
            return false;
        };
        if peer.session_id != admitted_session_id {
            return false;
        }
        peer.message_count += 1;
        peer.metadata_birth_pending = false;
        peer.metadata_indexed = true;
        peer.last_active = Instant::now();
        true
    }

    /// Check if Sidecar is healthy via HTTP.
    /// Uses retry with increasing timeout to avoid false positives when Bun is
    /// temporarily busy (MCP tool execution, heavy computation, GC pause).
    async fn check_sidecar_health(&self, port: u16) -> bool {
        let url = format!("http://127.0.0.1:{}/health", port);
        // Retry once with longer timeout before declaring unhealthy.
        // First attempt: 1.5s (handles normal load).
        // Retry: 3s (handles heavy MCP processing / GC pauses).
        for timeout_ms in [1500u64, 3000] {
            match self
                .http_client
                .get(&url)
                .timeout(Duration::from_millis(timeout_ms))
                .send()
                .await
            {
                Ok(resp) if resp.status().is_success() => return true,
                _ => {}
            }
        }
        false
    }

    /// Snapshot candidates only. The caller must hold the peer admission fence,
    /// check unfinished replies, and release owners outside the Router lock.
    pub fn idle_candidates(&self) -> Vec<(String, String, u16)> {
        self.peer_sessions
            .iter()
            .filter(|(_, ps)| {
                ps.sidecar_port > 0 && ps.last_active.elapsed().as_secs() >= IDLE_TIMEOUT_SECS
            })
            .map(|(key, ps)| (key.clone(), ps.session_id.clone(), ps.sidecar_port))
            .collect()
    }

    pub fn idle_binding_matches(&self, key: &str, session_id: &str, port: u16) -> bool {
        self.peer_sessions.get(key).is_some_and(|ps| {
            ps.session_id == session_id
                && ps.sidecar_port == port
                && ps.last_active.elapsed().as_secs() >= IDLE_TIMEOUT_SECS
        })
    }

    pub fn commit_idle_release(&mut self, key: &str, session_id: &str, port: u16) {
        if self.idle_binding_matches(key, session_id, port) {
            self.peer_sessions
                .get_mut(key)
                .expect("checked binding")
                .sidecar_port = 0;
        }
    }

    /// Get workspace path for a peer session (for attachment file saving).
    pub fn peer_session_workspace(&self, session_key: &str) -> Option<PathBuf> {
        self.peer_sessions
            .get(session_key)
            .map(|ps| ps.workspace_path.clone())
    }

    /// Get the default workspace path.
    pub fn default_workspace(&self) -> &PathBuf {
        &self.default_workspace
    }

    /// Find any active session with a running Sidecar.
    /// Returns (port, source_string, source_id) for cron tasks etc.
    /// Picks the most recently active session for deterministic behavior.
    pub fn find_any_active_session(&self) -> Option<(u16, String, String)> {
        self.peer_sessions
            .values()
            .filter(|ps| ps.sidecar_port > 0)
            .max_by_key(|ps| ps.last_active)
            .map(|ps| {
                (
                    ps.sidecar_port,
                    session_key_to_source_str(&ps.session_key),
                    ps.source_id.clone(),
                )
            })
    }

    /// Find any peer session (regardless of sidecar status).
    /// Returns (session_key, source_string, source_id).
    /// Used by heartbeat/cron to find a session to wake up even if sidecar was idle-collected.
    /// Picks the most recently active session for deterministic behavior.
    pub fn find_any_peer_session(&self) -> Option<(String, String, String)> {
        self.latest_private_peer_session_target()
            .map(|target| (target.session_key, target.source, target.source_id))
    }

    /// Return a private peer target by exact session key.
    /// Explicit Agent-level heartbeat targets use this and never fallback to
    /// another peer if it returns None.
    pub fn get_private_peer_session_target(
        &self,
        session_key: &str,
    ) -> Option<HeartbeatPeerTarget> {
        self.peer_sessions
            .get(session_key)
            .filter(|ps| ps.source_type == ImSourceType::Private)
            .map(peer_to_heartbeat_target)
    }

    /// Return the latest private peer target, ignoring sidecar liveness.
    /// Used only by legacy per-bot wakes that have no explicit Agent target.
    pub fn latest_private_peer_session_target(&self) -> Option<HeartbeatPeerTarget> {
        self.peer_sessions
            .values()
            .filter(|ps| ps.source_type == ImSourceType::Private)
            .max_by_key(|ps| ps.last_active)
            .map(peer_to_heartbeat_target)
    }

    pub fn active_private_peer_session_port(&self, session_key: &str) -> Option<u16> {
        self.peer_sessions
            .get(session_key)
            .filter(|ps| ps.source_type == ImSourceType::Private)
            .filter(|ps| ps.sidecar_port > 0)
            .map(|ps| ps.sidecar_port)
    }

    pub fn latest_active_private_peer_session_port(&self) -> Option<u16> {
        self.peer_sessions
            .values()
            .filter(|ps| ps.source_type == ImSourceType::Private)
            .filter(|ps| ps.sidecar_port > 0)
            .max_by_key(|ps| ps.last_active)
            .map(|ps| ps.sidecar_port)
    }

    pub fn peer_source_type(&self, session_key: &str) -> Option<ImSourceType> {
        self.peer_sessions
            .get(session_key)
            .map(|ps| ps.source_type.clone())
    }

    /// Touch session activity timestamp to prevent idle collection.
    /// Called after heartbeat successfully uses a sidecar.
    pub fn touch_session_activity(&mut self, session_key: &str) {
        if let Some(ps) = self.peer_sessions.get_mut(session_key) {
            ps.last_active = Instant::now();
        }
    }

    /// True only while this peer binding points at a Rust-minted session_id that
    /// has not yet been accepted by the sidecar as a real MyAgents session.
    pub fn metadata_birth_pending(&self, session_key: &str) -> bool {
        self.peer_sessions
            .get(session_key)
            .map(|ps| ps.metadata_birth_pending)
            .unwrap_or(false)
    }

    /// The sidecar accepted the first enqueue for this exact peer-session
    /// incarnation. The expected id fences delayed ACKs from an older binding:
    /// `session_key` is stable across runtime/model rotations, `session_id` is not.
    pub fn mark_metadata_birth_consumed_if_session(
        &mut self,
        session_key: &str,
        expected_session_id: &str,
    ) -> bool {
        let Some(ps) = self.peer_sessions.get_mut(session_key) else {
            return false;
        };
        if ps.session_id != expected_session_id || !ps.metadata_birth_pending {
            return false;
        }
        ps.metadata_birth_pending = false;
        ps.metadata_indexed = true;
        true
    }

    // ===== Surface handover helpers (PRD 0.2.14) =====

    /// True if a peer_session entry exists for the given session_key.
    pub fn has_peer_session(&self, session_key: &str) -> bool {
        self.peer_sessions.contains_key(session_key)
    }

    /// Snapshot a peer_session for read-only inspection (e.g. capture
    /// `prior_session_id` before we overwrite the entry during handover).
    pub fn peer_session_snapshot(&self, session_key: &str) -> Option<PeerSession> {
        self.peer_sessions.get(session_key).cloned()
    }

    pub fn restore_peer_history(&mut self, history: Vec<super::types::PeerSessionHistory>) {
        self.peer_history = merge_peer_history(self.agent_id.as_deref(), history);
    }

    pub fn peer_history(&self) -> Vec<super::types::PeerSessionHistory> {
        let mut history = self.peer_history.clone();
        for peer in self.peer_sessions.values() {
            let entry = history.entry(peer.session_key.clone()).or_insert_with(|| {
                super::types::PeerSessionHistory {
                    session_key: peer.session_key.clone(),
                    source_type: peer.source_type.clone(),
                    source_id: peer.source_id.clone(),
                    source_display_name: peer.source_display_name.clone(),
                    user_id: None,
                    user_username: None,
                    workspace_path: peer.workspace_path.display().to_string(),
                    session_ids: Vec::new(),
                    last_active: None,
                }
            });
            if peer.source_display_name.is_some() {
                entry.source_display_name = peer.source_display_name.clone();
            }
            if (peer.metadata_indexed || !peer.metadata_birth_pending)
                && !entry.session_ids.contains(&peer.session_id)
            {
                entry.session_ids.push(peer.session_id.clone());
            }
        }
        let mut entries: Vec<_> = history.into_values().collect();
        entries.sort_by(|a, b| a.session_key.cmp(&b.session_key));
        entries
    }

    fn remember_current_peers(&mut self) {
        self.peer_history = self
            .peer_history()
            .into_iter()
            .map(|entry| (entry.session_key.clone(), entry))
            .collect();
    }

    pub fn knows_peer(&self, key: &str) -> bool {
        self.peer_sessions.contains_key(key) || self.peer_history.contains_key(key)
    }

    /// Insert-or-replace a peer_session — used by handover to redirect a
    /// channel binding to a new session_id. Caller is responsible for
    /// SidecarOwner accounting (release old, ensure new) — this method only
    /// touches the router's HashMap.
    pub fn upsert_peer_session(&mut self, ps: PeerSession) {
        self.remember_current_peers();
        self.peer_sessions.insert(ps.session_key.clone(), ps);
    }

    /// Stage the owner-scoped `/new` binding. The old Sidecar identity is not
    /// touched; its Agent owner is released only after the caller durably
    /// projects this pending peer state.
    fn workspace_snapshot_for_new_session(&self) -> Result<Option<crate::session_metadata::SessionWorkspace>, String> {
        let project_id = self.agent_id.as_deref().and_then(super::config_store::project_id_for_agent);
        match project_id {
            Some(id) => crate::session_metadata::current_project_workspace(&id)?
                .map(Some).ok_or_else(|| "Agent workspace no longer exists".to_string()),
            None => Ok(None),
        }
    }

    pub fn stage_new_session_binding(&mut self, session_key: &str) -> Result<PeerBindingTransition, String> {
        let workspace = self.workspace_snapshot_for_new_session()?
            .map(|snapshot| PathBuf::from(snapshot.agent_dir))
            .unwrap_or_else(|| self.default_workspace.clone());
        Ok(self.stage_binding_for_workspace(session_key, workspace))
    }

    fn stage_binding_for_workspace(&mut self, session_key: &str, workspace: PathBuf) -> PeerBindingTransition {
        self.remember_current_peers();
        let prior = self.peer_sessions.get(session_key).cloned();
        let target_session_id = uuid::Uuid::new_v4().to_string();
        let next = match prior.as_ref() {
            Some(peer) => PeerSession {
                session_id: target_session_id.clone(),
                sidecar_port: 0,
                workspace_path: workspace,
                message_count: 0,
                metadata_birth_pending: true,
                metadata_indexed: false,
                last_active: Instant::now(),
                ..peer.clone()
            },
            None => {
                let (source_type, source_id) = parse_session_key(session_key);
                PeerSession {
                    session_key: session_key.to_string(),
                    session_id: target_session_id.clone(),
                    sidecar_port: 0,
                    workspace_path: workspace,
                    source_type,
                    source_id,
                    source_display_name: None,
                    last_sender_name: None,
                    message_count: 0,
                    metadata_birth_pending: true,
                    metadata_indexed: false,
                    last_active: Instant::now(),
                }
            }
        };
        self.peer_sessions.insert(session_key.to_string(), next);
        PeerBindingTransition {
            session_key: session_key.to_string(),
            prior,
            target_session_id,
        }
    }

    /// A metadata-first IM birth uses the returned Product Session id, never a second UUID.
    pub fn stage_materialized_session_binding(
        &mut self,
        session_key: &str,
        session_id: &str,
    ) -> PeerBindingTransition {
        let workspace = crate::session_metadata::persisted_session_workspace(session_id)
            .map(|metadata| PathBuf::from(metadata.agent_dir))
            .unwrap_or_else(|| self.default_workspace.clone());
        let mut transition = self.stage_binding_for_workspace(session_key, workspace);
        transition.target_session_id = session_id.to_string();
        if let Some(peer) = self.peer_sessions.get_mut(session_key) {
            peer.session_id = session_id.to_string();
            peer.metadata_birth_pending = false;
            peer.metadata_indexed = true;
        }
        transition
    }

    pub(super) fn stage_primary_session_binding(
        &mut self,
        session_key: &str,
        session_id: &str,
        persisted_activity: Option<&str>,
    ) -> PeerBindingTransition {
        let previous_activity = self.get_peer_session(session_key).map(|peer| peer.last_active);
        let restored = self.peer_history.get(session_key).and_then(|peer| peer.last_active)
            .or_else(|| persisted_activity.and_then(|timestamp| timestamp.parse().ok()))
            .and_then(|timestamp| chrono::Utc::now().signed_duration_since(timestamp).to_std().ok())
            .and_then(|age| Instant::now().checked_sub(age));
        let transition = self.stage_materialized_session_binding(session_key, session_id);
        if let (Some(activity), Some(peer)) = (
            restored.or(previous_activity), self.peer_sessions.get_mut(session_key),
        ) {
            peer.last_active = activity;
        }
        transition
    }

    /// Restore only the exact transition target. A later binding incarnation
    /// wins and cannot be overwritten by stale rollback work.
    pub fn rollback_peer_binding_transition(&mut self, transition: &PeerBindingTransition) -> bool {
        let current_matches = self
            .peer_sessions
            .get(&transition.session_key)
            .is_some_and(|peer| peer.session_id == transition.target_session_id);
        if !current_matches {
            return false;
        }
        if let Some(prior) = transition.prior.clone() {
            self.peer_sessions
                .insert(transition.session_key.clone(), prior);
        } else {
            self.peer_sessions.remove(&transition.session_key);
        }
        true
    }

    pub(super) fn remove_exact_peer_session(&mut self, key: &str, session_id: &str) {
        if self.peer_sessions.get(key).is_some_and(|peer| peer.session_id == session_id) {
            self.remember_current_peers();
            self.peer_sessions.remove(key);
        }
    }

    /// Remove every peer_session bound to `session_id` except `keep_session_key`.
    ///
    /// Handover uses this to enforce the global invariant that a desktop
    /// session can be bound to only one live IM channel at a time. The router
    /// only owns its local HashMap; the caller remains responsible for
    /// SidecarOwner release and any cross-router coordination.
    pub fn remove_peer_sessions_for_session_except(
        &mut self,
        session_id: &str,
        keep_session_key: Option<&str>,
    ) -> Vec<PeerSession> {
        self.remember_current_peers();
        let keys: Vec<String> = self
            .peer_sessions
            .iter()
            .filter(|(key, ps)| {
                ps.session_id == session_id
                    && keep_session_key.map_or(true, |keep| key.as_str() != keep)
            })
            .map(|(key, _)| key.clone())
            .collect();

        keys.into_iter()
            .filter_map(|key| self.peer_sessions.remove(&key))
            .collect()
    }

    /// Pick the most-recently-active peer_session_key in this channel.
    /// Used as the handover target — preserves "talk to the same chat,
    /// different session backend" semantics.
    pub fn most_recent_peer_session_key(&self) -> Option<String> {
        self.peer_sessions
            .values()
            .max_by_key(|ps| ps.last_active)
            .map(|ps| ps.session_key.clone())
    }

    /// Iterate over the channel's peer_sessions (read-only). Used by the
    /// mirror endpoint (`/api/im/mirror`) to find which channel binds a given
    /// session_id without exposing the full HashMap.
    pub fn peer_sessions_iter(&self) -> impl Iterator<Item = &PeerSession> {
        self.peer_sessions.values()
    }

    /// Snapshot the set of peer_session_keys currently bound. Used by the
    /// runtime-change orchestrator (`runtime_change.rs`) to iterate without
    /// holding a borrow into the HashMap during async freeze HTTP calls.
    pub fn peer_session_keys(&self) -> Vec<String> {
        self.peer_sessions.keys().cloned().collect()
    }

    /// Get active peer session info (for health state)
    pub fn active_sessions(&self) -> Vec<super::types::ImActiveSession> {
        let now_instant = Instant::now();
        let now_utc = chrono::Utc::now();
        let mut sessions: Vec<_> = self
            .peer_sessions
            .values()
            .map(|ps| super::types::ImActiveSession {
                session_key: ps.session_key.clone(),
                session_id: ps.session_id.clone(),
                source_type: ps.source_type.clone(),
                source_id: Some(ps.source_id.clone()),
                source_display_name: ps.source_display_name.clone(),
                last_sender_name: ps.last_sender_name.clone(),
                workspace_path: ps.workspace_path.display().to_string(),
                message_count: ps.message_count,
                metadata_birth_pending: ps.metadata_birth_pending,
                metadata_indexed: ps.metadata_indexed,
                last_active: chrono::Duration::from_std(
                    now_instant.saturating_duration_since(ps.last_active),
                )
                .ok()
                .and_then(|age| now_utc.checked_sub_signed(age))
                .unwrap_or(now_utc)
                .to_rfc3339(),
            })
            .collect();
        sessions.sort_by(|a, b| b.last_active.cmp(&a.last_active));
        sessions
    }

    /// Restore peer sessions from persisted health state (startup recovery).
    /// Sidecar ports are set to 0 — the first message will trigger re-creation.
    ///
    /// Session IDs are restored from persisted state so Bun can resume the conversation
    /// via --session-id → SDK resume. This preserves IM conversation history across app restarts.
    ///
    /// Existing indexed Sessions keep their execution directory across restart.
    pub async fn restore_sessions(
        &mut self,
        sessions: &[super::types::ImActiveSession],
    ) -> Result<(), String> {
        if sessions.is_empty() {
            return Ok(());
        }
        let session_ids = sessions
            .iter()
            .map(|session| session.session_id.as_str())
            .collect::<Vec<_>>();
        let _lifecycle = crate::sidecar::acquire_session_lifecycle(&session_ids).await;
        let mut sessions = sessions.to_vec();
        for session in &mut sessions {
            match crate::sidecar::has_persisted_session_owner(&session.session_id).await {
                Ok(true) => {
                    // Missing SessionStore metadata normally rotates a stale IM binding.
                    // A durable Goal/task owns this identity, so keep it birth-pending
                    // until its owner has reconciled instead of silently forking it.
                    session.metadata_birth_pending = true;
                    session.metadata_indexed = false;
                }
                Ok(false) => {}
                Err(error) => {
                    session.metadata_birth_pending = true;
                    session.metadata_indexed = false;
                    ulog_warn!(
                        "[im-router] Preserving restored Session identity {} because owner lookup failed: {}",
                        short_id(&session.session_id),
                        error
                    );
                }
            }
        }
        // A single snapshot proves both existence and the original execution
        // directory. Never rotate a peer or cache defaults on a read failure.
        let root = crate::app_dirs::myagents_data_dir().ok_or("Home directory unavailable")?;
        let ids = sessions.iter().map(|s| s.session_id.clone()).collect();
        let mut unresolved = HashSet::new();
        let mut workspaces = HashMap::new();
        for row in crate::session_index::restore_paths(&root, &ids)? {
            let id = row["id"].as_str().ok_or("Session identity missing")?;
            if row["unresolved"] == 1 {
                unresolved.insert(id.to_owned());
                continue;
            }
            let dir = row["agentDir"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or("Session workspace missing")?;
            workspaces.insert(id.to_owned(), PathBuf::from(dir));
        }
        self.restore_sessions_with_metadata_lookup(&sessions, &unresolved, |sid| {
            workspaces.get(sid).cloned()
        });
        Ok(())
    }

    fn restore_sessions_with_metadata_lookup<F>(
        &mut self,
        sessions: &[super::types::ImActiveSession],
        unresolved: &HashSet<String>,
        workspace: F,
    ) where
        F: Fn(&str) -> Option<PathBuf>,
    {
        for s in sessions {
            let session_key = match &self.agent_id {
                Some(agent_id) => canonical_agent_peer_key(agent_id, &s.session_key).into_owned(),
                None => s.session_key.clone(),
            };
            let (source_type, source_id) = parse_session_key(&session_key);
            if source_type == ImSourceType::Private {
                let history = self.peer_history.entry(session_key.clone()).or_insert_with(|| {
                    let mut history = super::types::PeerSessionHistory::from_active(s);
                    history.session_key = session_key.clone();
                    history
                });
                if (s.metadata_indexed || !s.metadata_birth_pending)
                    && !history.session_ids.contains(&s.session_id)
                {
                    history.session_ids.push(s.session_id.clone());
                }
                history.last_active = history.last_active.max(s.last_observed_activity());
            }
            // Old snapshots can contain both aliases. A legacy row carries
            // history but cannot replace an already restored canonical route.
            if session_key != s.session_key && self.peer_sessions.contains_key(&session_key) {
                continue;
            }
            let uncertain = unresolved.contains(&s.session_id);
            let persisted = if uncertain {
                // Keep the original health snapshot until the index is readable.
                Some(PathBuf::from(&s.workspace_path))
            } else {
                workspace(&s.session_id)
            };
            let disposition = reconcile_peer_metadata(
                s.metadata_birth_pending,
                s.metadata_indexed,
                persisted.is_some(),
            );
            // Keep an uncertain binding exactly as it was. Before the next
            // ingress, the single-ID lookup will refuse to use or rotate it.
            let (session_id, message_count, metadata_birth_pending, metadata_indexed) =
                match disposition {
                    _ if uncertain => (
                        s.session_id.clone(),
                        s.message_count,
                        s.metadata_birth_pending,
                        s.metadata_indexed,
                    ),
                    PeerMetadataDisposition::Indexed => {
                        (s.session_id.clone(), s.message_count, false, true)
                    }
                    PeerMetadataDisposition::BirthPending => {
                        (s.session_id.clone(), s.message_count, true, false)
                    }
                    PeerMetadataDisposition::RotateStale => {
                        let new_session_id = uuid::Uuid::new_v4().to_string();
                        ulog_info!(
                            "[im-router] Rotated stale restored peer session: {} -> {} (session_key={})",
                            short_id(&s.session_id),
                            short_id(&new_session_id),
                            session_key
                        );
                        (new_session_id, 0, true, false)
                    }
                };
            self.peer_sessions.insert(
                session_key.clone(),
                PeerSession {
                    session_key: session_key.clone(),
                    sidecar_port: 0, // Sidecar not running yet; ensure_sidecar will start it
                    workspace_path: persisted.unwrap_or_else(|| self.default_workspace.clone()),
                    session_id,
                    source_type,
                    source_id,
                    source_display_name: s.source_display_name.clone(),
                    last_sender_name: s.last_sender_name.clone(),
                    message_count,
                    metadata_birth_pending,
                    metadata_indexed,
                    last_active: Instant::now(),
                },
            );
        }
        if !sessions.is_empty() {
            ulog_info!(
                "[im-router] Restored {} peer session(s) from previous run (workspace={})",
                sessions.len(),
                self.default_workspace.display(),
            );
        }
    }

    /// Get all unique active Sidecar ports (for hot-reload config broadcast).
    pub fn active_sidecar_ports(&self) -> Vec<u16> {
        let mut seen = std::collections::HashSet::new();
        self.peer_sessions
            .values()
            .filter(|ps| ps.sidecar_port > 0)
            .filter_map(|ps| {
                if seen.insert(ps.sidecar_port) {
                    Some(ps.sidecar_port)
                } else {
                    None
                }
            })
            .collect()
    }

    /// Update default workspace path (hot-reload, only affects new sessions).
    pub fn set_default_workspace(&mut self, path: PathBuf) {
        self.default_workspace = path;
    }

    /// Get a reference to the HTTP client (for callers that need to sync config outside the lock).
    pub fn http_client(&self) -> &Client {
        &self.http_client
    }

    /// Release all sessions and DROP the peer→session binding map.
    ///
    /// **Destructive.** Use only when the bot itself is being torn down
    /// (`shutdown_bot_instance`) — after a successful call, `peer_sessions` is
    /// empty, so any handover / message-routing / `most_recent_peer_session_key`
    /// lookup will treat the channel as if it had never seen a chat. Failed
    /// releases retain their binding so the lifecycle owner can report the
    /// incomplete teardown instead of silently losing retry evidence. For
    /// hot-reload paths that just need sidecars to restart (e.g. runtime
    /// switch), use [`Self::release_all_sidecars_preserve_bindings`] instead.
    pub async fn release_all(&mut self, manager: &ManagedSidecarManager) -> Result<usize, String> {
        let count = self.peer_sessions.len();
        let keys: Vec<String> = self.peer_sessions.keys().cloned().collect();
        let mut released = 0usize;
        let mut failures = Vec::new();
        for key in keys {
            if let Some(ps) = self.peer_sessions.get(&key) {
                let owner = super::channel_sidecar_owner(self.channel_id.as_deref(), &key);
                match release_session_sidecar(manager, &ps.session_id, &owner).await {
                    Ok(_) => {
                        self.peer_sessions.remove(&key);
                        released += 1;
                    }
                    Err(error) => failures.push(format!("{}: {}", ps.session_id, error)),
                }
            }
        }
        if released > 0 {
            ulog_info!(
                "[im-router] release_all: dropped {} peer_session(s) and released their sidecars",
                released,
            );
        }
        if failures.is_empty() {
            Ok(released)
        } else {
            Err(format!(
                "failed to release {} of {} Sidecar owner(s): {}",
                failures.len(),
                count,
                failures.join("; ")
            ))
        }
    }

    /// Release running Sidecars but PRESERVE the peer→session bindings.
    ///
    /// Used by hot-reload paths where the next IM message must spawn a fresh
    /// Sidecar (e.g. runtime change from `builtin` → `claude-code`), but the
    /// channel→chat binding must survive so handover / message routing /
    /// `/new` resume keep working. Each entry's `sidecar_port` is zeroed —
    /// `prepare_ensure_sidecar` will see the existing peer_session and re-mint
    /// the Sidecar on the next dispatch, reusing the same `session_id` so the
    /// SDK conversation resumes seamlessly.
    pub async fn release_all_sidecars_preserve_bindings(
        &mut self,
        manager: &ManagedSidecarManager,
    ) {
        let mut released = 0_usize;
        let keys: Vec<String> = self.peer_sessions.keys().cloned().collect();
        for key in keys {
            if let Some(ps) = self.peer_sessions.get_mut(&key) {
                let owner = super::channel_sidecar_owner(self.channel_id.as_deref(), &key);
                let _ = release_session_sidecar(manager, &ps.session_id, &owner).await;
                ps.sidecar_port = 0;
                released += 1;
            }
        }
        if released > 0 {
            ulog_info!(
                "[im-router] Released {} sidecar(s); {} peer_session binding(s) preserved for resume",
                released,
                self.peer_sessions.len(),
            );
        }
    }
}

/// Derive source string (e.g. "telegram_private") from session key.
fn session_key_to_source_str(session_key: &str) -> String {
    if session_key.contains("telegram") && session_key.contains("private") {
        "telegram_private".to_string()
    } else if session_key.contains("telegram") && session_key.contains("group") {
        "telegram_group".to_string()
    } else if session_key.contains("feishu") && session_key.contains("private") {
        "feishu_private".to_string()
    } else if session_key.contains("feishu") && session_key.contains("group") {
        "feishu_group".to_string()
    } else {
        "telegram_private".to_string()
    }
}

fn peer_to_heartbeat_target(ps: &PeerSession) -> HeartbeatPeerTarget {
    HeartbeatPeerTarget {
        session_key: ps.session_key.clone(),
        source: session_key_to_source_str(&ps.session_key),
        source_id: ps.source_id.clone(),
        last_active: ps.last_active,
    }
}

/// Upgrade only the legacy built-in namespace. The protocol and full peer
/// address remain intact, including any colons in the peer address.
pub(super) fn canonical_agent_peer_key<'a>(agent_id: &str, key: &'a str) -> std::borrow::Cow<'a, str> {
    match key.strip_prefix("im:") {
        Some(peer) => format!("agent:{agent_id}:{peer}").into(),
        None => key.into(),
    }
}

pub(crate) fn peer_binding_keys(agent_id: Option<&str>, key: &str) -> Vec<String> {
    let Some(agent_id) = agent_id else { return vec![key.to_owned()]; };
    let canonical = canonical_agent_peer_key(agent_id, key);
    let legacy = canonical.strip_prefix(&format!("agent:{agent_id}:")).map(|peer| format!("im:{peer}"));
    std::iter::once(canonical.into_owned()).chain(legacy).collect()
}

/// Collapse legacy aliases while retaining every Session owned by that peer.
pub(super) fn merge_peer_history(
    agent_id: Option<&str>,
    history: impl IntoIterator<Item = super::types::PeerSessionHistory>,
) -> HashMap<String, super::types::PeerSessionHistory> {
    let mut peers = HashMap::new();
    for mut entry in history {
        let key = match agent_id {
            Some(agent_id) => canonical_agent_peer_key(agent_id, &entry.session_key).into_owned(),
            None => entry.session_key.clone(),
        };
        entry.session_key.clone_from(&key);
        match peers.entry(key) {
            std::collections::hash_map::Entry::Vacant(slot) => { slot.insert(entry); }
            std::collections::hash_map::Entry::Occupied(mut slot) => {
                let stored = slot.get_mut();
                // Preserve metadata from the more recently observed alias
                // and the union of all Sessions this same peer has owned.
                if entry.last_active > stored.last_active {
                    std::mem::swap(stored, &mut entry);
                }
                stored.source_display_name = stored.source_display_name.take().or(entry.source_display_name);
                stored.user_id = stored.user_id.take().or(entry.user_id);
                stored.user_username = stored.user_username.take().or(entry.user_username);
                for id in entry.session_ids {
                    if !stored.session_ids.contains(&id) {
                        stored.session_ids.push(id);
                    }
                }
            }
        }
    }
    peers
}

/// Parse session key into (source_type, source_id)
/// Supports both legacy and new format:
///   Legacy: im:{platform}:{private|group}:{id}
///   New:    agent:{agentId}:{channelType}:{private|group}:{id}
///
/// NOTE: Both channelType AND source_id may contain colons:
///   - channelType: "openclaw:feishu" (OpenClaw plugin names)
///   - source_id:   "group:abc123"    (DingTalk group chat IDs)
/// We search FORWARD from the platform start position for the FIRST
/// "private"/"group" token, since platform names never contain these words
/// while source_id may (e.g. DingTalk "group:{openConversationId}").
pub fn parse_session_key(session_key: &str) -> (ImSourceType, String) {
    let parts: Vec<&str> = session_key.split(':').collect();

    // Determine where to start searching (skip fixed prefix fields)
    let search_start = if parts.len() >= 5 && parts[0] == "agent" {
        2 // agent:{agentId}: — platform starts at index 2
    } else if parts.len() >= 4 {
        1 // im: — platform starts at index 1
    } else {
        return (ImSourceType::Private, session_key.to_string());
    };

    // Find the FIRST "private" or "group" after the prefix — this is the source_type marker.
    // Platform names (telegram, feishu, dingtalk, openclaw:xxx) don't contain these words.
    if let Some(rel_pos) = parts[search_start..]
        .iter()
        .position(|p| *p == "private" || *p == "group")
    {
        let abs_pos = search_start + rel_pos;
        let source_type = match parts[abs_pos] {
            "group" => ImSourceType::Group,
            _ => ImSourceType::Private,
        };
        let source_id = parts[abs_pos + 1..].join(":");
        (source_type, source_id)
    } else {
        (ImSourceType::Private, session_key.to_string())
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    use super::{
        parse_session_key, peer_binding_source_requires_freeze, reconcile_peer_metadata,
        EnsureSidecarInfo, EnsureSidecarPrep, PeerMetadataDisposition, RouteError, SessionRouter,
    };
    use crate::im::types::{ImActiveSession, PeerSession};
    use crate::sidecar::{SidecarManager, SidecarOwner};

    #[test]
    fn enqueue_server_error_does_not_prove_input_was_rejected() {
        // Metadata persistence can fail after SessionEngine accepts the input.
        // Keep its reply lease and reconcile the same request, just as for a lost ACK.
        assert!(RouteError::Response(500, "metadata write failed".into()).admission_is_unknown());
        assert!(RouteError::Response(503, "unavailable".into()).admission_is_unknown());
        assert!(RouteError::Unavailable("connection closed".into()).admission_is_unknown());
        assert!(!RouteError::Response(409, "runtime mismatch".into()).admission_is_unknown());
        assert!(!RouteError::Setup("startup failed".into()).admission_is_unknown());
    }

    fn peer(session_key: &str, session_id: &str) -> PeerSession {
        let (source_type, source_id) = parse_session_key(session_key);
        PeerSession {
            session_key: session_key.to_string(),
            session_id: session_id.to_string(),
            sidecar_port: 0,
            workspace_path: PathBuf::from("/tmp/workspace"),
            source_type,
            source_id,
            source_display_name: None,
            last_sender_name: None,
            message_count: 0,
            metadata_birth_pending: false,
            metadata_indexed: true,
            last_active: Instant::now(),
        }
    }

    #[test]
    fn protocol_binding_repair_preserves_canonical_sessions_and_alias_only_history() {
        use crate::im::types::{ImPlatform, ImSourceType};
        for (configured, registered, private, group) in [
            (
                ImPlatform::OpenClaw("wecom-openclaw-plugin".into()),
                ImPlatform::OpenClaw("wecom".into()),
                "u",
                "g",
            ),
            (
                ImPlatform::OpenClaw("openclaw-lark".into()),
                ImPlatform::OpenClaw("feishu".into()),
                "user:ou_u",
                "chat:oc_g",
            ),
        ] {
            let mut router = SessionRouter::new_for_agent(PathBuf::from("/synthetic"), "a".into());
            for (source, id, sid) in [
                (ImSourceType::Private, private, "private"),
                (ImSourceType::Group, group, "group"),
            ] {
                let alias = router.session_key_for_peer(&configured, &source, id);
                let canonical_id = crate::im::channel_messaging::inbound_peer_id(&registered, id);
                let canonical = router.session_key_for_peer(&registered, &source, &canonical_id);
                router.upsert_peer_session(peer(&alias, &format!("duplicate-{sid}")));
                router.upsert_peer_session(peer(&canonical, sid));
            }
            assert_eq!(
                router
                    .reconcile_protocol_bindings(&configured, &registered)
                    .unwrap(),
                2
            );
            let active = router.active_sessions();
            assert_eq!(active.len(), 2);
            assert!(active
                .iter()
                .all(|p| p.session_id == "private" || p.session_id == "group"));
            let mut restored =
                SessionRouter::new_for_agent(PathBuf::from("/synthetic"), "a".into());
            restored.restore_sessions_with_metadata_lookup(&active, &HashSet::new(), |_| {
                Some(PathBuf::from("/tmp/workspace"))
            });
            assert_eq!(
                restored
                    .reconcile_protocol_bindings(&configured, &registered)
                    .unwrap(),
                0
            );
            assert_eq!(restored.active_sessions().len(), 2);
            let mut lone = SessionRouter::new(PathBuf::from("/synthetic"));
            let key = lone.session_key_for_peer(&configured, &ImSourceType::Private, private);
            lone.upsert_peer_session(peer(&key, "history"));
            lone.reconcile_protocol_bindings(&configured, &registered)
                .unwrap();
            let one = lone.active_sessions();
            assert_eq!(one.len(), 1);
            assert_eq!(one[0].session_id, "history");
            assert_eq!(
                one[0].source_id.as_deref(),
                Some(crate::im::channel_messaging::inbound_peer_id(&registered, private).as_str())
            );
        }
    }

    #[test]
    fn protocol_binding_repair_rejects_ambiguity_and_foreign_keys_without_partial_mutation() {
        use crate::im::types::ImPlatform;
        let configured = ImPlatform::OpenClaw("openclaw-lark".into());
        let registered = ImPlatform::OpenClaw("feishu".into());
        for other in [
            "agent:a:openclaw:feishu:private:user:ou_u",
            "agent:other:openclaw:feishu:private:ou_u",
        ] {
            let mut router = SessionRouter::new_for_agent(PathBuf::from("/synthetic"), "a".into());
            let alias = "agent:a:openclaw:openclaw-lark:private:user:ou_u";
            router.upsert_peer_session(peer(alias, "one"));
            router.upsert_peer_session(peer(other, "two"));
            assert!(router
                .reconcile_protocol_bindings(&configured, &registered)
                .is_err());
            assert_eq!(
                router.peer_session_snapshot(alias).unwrap().session_id,
                "one"
            );
            assert_eq!(
                router.peer_session_snapshot(other).unwrap().session_id,
                "two"
            );
        }
    }

    #[test]
    fn native_and_same_id_plugin_bindings_remain_isolated_and_unchanged() {
        use crate::im::types::{ImPlatform, ImSourceType};
        for platform in [
            ImPlatform::Telegram,
            ImPlatform::Feishu,
            ImPlatform::Dingtalk,
            ImPlatform::OpenClaw("qqbot".into()),
            ImPlatform::OpenClaw("openclaw-weixin".into()),
        ] {
            let mut router = SessionRouter::new_for_agent(PathBuf::from("/synthetic"), "a".into());
            for (source, sid) in [
                (ImSourceType::Private, "private"),
                (ImSourceType::Group, "group"),
            ] {
                let key = router.session_key_for_peer(&platform, &source, "same-id");
                router.upsert_peer_session(peer(&key, sid));
            }
            assert_eq!(
                router
                    .reconcile_protocol_bindings(&platform, &platform)
                    .unwrap(),
                0
            );
            assert_eq!(router.active_sessions().len(), 2);
            let other = SessionRouter::new_for_agent(PathBuf::from("/synthetic"), "other".into());
            assert_ne!(
                router.session_key_for_peer(&platform, &ImSourceType::Private, "same-id"),
                other.session_key_for_peer(&platform, &ImSourceType::Private, "same-id")
            );
        }
    }

    #[test]
    fn missing_name_cannot_transfer_previous_group_senders_identity() {
        use crate::im::types::{ImMessage, ImPlatform, ImSourceType};
        let mut router = SessionRouter::new(PathBuf::from("/tmp/workspace"));
        let key = "agent:a:telegram:group:g";
        let mut known = peer(key, "session");
        known.source_display_name = Some("Team".into());
        known.last_sender_name = Some("Alice".into());
        router.upsert_peer_session(known);
        // The next event is from a different member whose name is unavailable.
        let mut msg = ImMessage {
            access_admission: None,
            source_metadata: Default::default(),
            chat_id: "g".into(),
            message_id: "m".into(),
            text: "hello".into(),
            sender_id: "u".into(),
            sender_name: None,
            account_id: None,
            source_type: ImSourceType::Group,
            platform: ImPlatform::Telegram,
            timestamp: chrono::Utc::now(),
            attachments: vec![],
            media_group_id: None,
            is_mention: true,
            reply_to_bot: false,
            hint_group_name: None,
            reply_to_body: None,
            group_system_prompt: None,
            request_id: String::new(),
            delivery_protocol: None,
        };
        msg.sender_id = "alice-id".into();
        msg.sender_name = Some("Alice".into());
        router.update_peer_metadata_from_message(key, &msg);
        msg.sender_id = "bob-id".into();
        msg.sender_name = None;
        router.update_peer_metadata_from_message(key, &msg);
        let snapshot = router.peer_session_snapshot(key).unwrap();
        assert_eq!(snapshot.source_display_name.as_deref(), Some("Team"));
        assert_eq!(snapshot.last_sender_name, None);
        msg.hint_group_name = Some("Renamed".into());
        router.update_peer_metadata_from_message(key, &msg);
        assert_eq!(
            router
                .peer_session_snapshot(key)
                .unwrap()
                .source_display_name
                .as_deref(),
            Some("Renamed")
        );
        assert!(router.peer_history()[0].user_id.is_none(), "a group sender is not a private peer");
    }

    #[test]
    fn private_sender_identity_survives_history_persistence_without_rewriting_delivery() {
        use crate::im::types::{ImMessage, ImPlatform, ImSourceType};
        let mut router = SessionRouter::new(PathBuf::from("/synthetic"));
        let key = "agent:a:feishu:private:oc_p2p";
        router.upsert_peer_session(peer(key, "session"));
        let msg = ImMessage {
            access_admission: None, source_metadata: Default::default(),
            chat_id: "oc_p2p".into(), message_id: "m".into(), text: "hello".into(),
            sender_id: "ou_sender".into(), sender_name: Some("Sender".into()), account_id: None,
            source_type: ImSourceType::Private, platform: ImPlatform::Feishu,
            timestamp: chrono::Utc::now(), attachments: vec![], media_group_id: None,
            is_mention: false, reply_to_bot: false, hint_group_name: None,
            reply_to_body: None, group_system_prompt: None, request_id: String::new(), delivery_protocol: None,
        };
        router.update_peer_metadata_from_message(key, &msg);
        let bytes = serde_json::to_vec(&router.peer_history()).unwrap();
        let mut restored = SessionRouter::new(PathBuf::from("/synthetic"));
        restored.restore_peer_history(serde_json::from_slice(&bytes).unwrap());
        let history = restored.peer_history();
        assert_eq!(history[0].user_id.as_deref(), Some("ou_sender"));
        assert_eq!(history[0].source_id, "oc_p2p");
        assert_eq!(history[0].session_key, key);
    }

    #[tokio::test]
    async fn cold_start_releases_router_for_context_callback_and_preserves_peer_isolation() {
        let group = "agent:a:openclaw:wecom:group:g";
        let private = "agent:a:openclaw:wecom:private:u";
        let mut initial = SessionRouter::new(PathBuf::from("/tmp/workspace"));
        initial.upsert_peer_session(peer(group, "group-session"));
        initial.upsert_peer_session(peer(private, "private-session"));
        let router = Arc::new(tokio::sync::Mutex::new(initial));
        let info = EnsureSidecarInfo {
            channel_id: None,
            session_key: group.into(),
            session_id: "group-session".into(),
            workspace: PathBuf::from("/tmp/workspace"),
            workspace_snapshot: None,
            prev_count: 7,
            metadata_birth_pending: false,
            metadata_indexed: true,
            runtime_override: None,
            runtime_source_override: None,
        };
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            SessionRouter::complete_ensure_sidecar(
                &router,
                group,
                EnsureSidecarPrep::NeedCreate(info.clone()),
                |_| async {
                    // Equivalent to the Management API callback required before
                    // Sidecar readiness: it needs the same channel routing mutex.
                    let guard = router.lock().await;
                    assert_eq!(
                        guard.peer_session_snapshot(group).unwrap().session_id,
                        "group-session"
                    );
                    assert_eq!(
                        guard.peer_session_snapshot(private).unwrap().session_id,
                        "private-session"
                    );
                    Ok((1234, true))
                },
            ),
        )
        .await
        .expect("startup must not hold the callback's router lock")
        .unwrap();
        assert_eq!(result, (1234, true));
        let restored = router.lock().await.peer_session_snapshot(group).unwrap();
        assert_eq!(restored.session_id, "group-session");
        assert_eq!(restored.message_count, 7);
        assert_eq!(restored.sidecar_port, 1234);
        assert_eq!(
            router
                .lock()
                .await
                .peer_session_snapshot(private)
                .unwrap()
                .sidecar_port,
            0
        );
        let reused = SessionRouter::complete_ensure_sidecar(
            &router,
            group,
            EnsureSidecarPrep::Healthy(1234),
            |_| async {
                panic!("healthy Sidecar must not be recreated");
            },
        )
        .await
        .unwrap();
        assert_eq!(reused, (1234, false));
        let failed = SessionRouter::complete_ensure_sidecar(
            &router,
            group,
            EnsureSidecarPrep::NeedCreate(info),
            |_| async { Err("synthetic startup failure".into()) },
        )
        .await;
        assert!(failed.is_err());
        assert_eq!(
            router
                .lock()
                .await
                .peer_session_snapshot(group)
                .unwrap()
                .sidecar_port,
            1234
        );
    }

    #[test]
    fn heartbeat_private_target_helper_rejects_group_session() {
        let mut router = SessionRouter::new(PathBuf::from("/tmp/workspace"));
        router.upsert_peer_session(peer("agent:a:openclaw:weixin:group:g1", "g1"));
        router.upsert_peer_session(peer("agent:a:openclaw:weixin:private:u1", "p1"));

        assert!(router
            .get_private_peer_session_target("agent:a:openclaw:weixin:group:g1")
            .is_none());
        assert_eq!(
            router
                .get_private_peer_session_target("agent:a:openclaw:weixin:private:u1")
                .map(|target| target.session_key),
            Some("agent:a:openclaw:weixin:private:u1".to_string())
        );
    }

    #[test]
    fn latest_private_heartbeat_target_ignores_newer_group() {
        let mut router = SessionRouter::new(PathBuf::from("/tmp/workspace"));
        let mut old_private = peer("agent:a:openclaw:weixin:private:old", "p-old");
        old_private.last_active = Instant::now() - std::time::Duration::from_secs(60);
        let mut current_private = peer("agent:a:openclaw:weixin:private:current", "p-current");
        current_private.last_active = Instant::now() - std::time::Duration::from_secs(10);
        let newer_group = peer("agent:a:openclaw:weixin:group:g1", "g1");
        router.upsert_peer_session(old_private);
        router.upsert_peer_session(current_private);
        router.upsert_peer_session(newer_group);

        assert_eq!(
            router
                .latest_private_peer_session_target()
                .map(|target| target.session_key),
            Some("agent:a:openclaw:weixin:private:current".to_string())
        );
    }

    #[test]
    fn remove_peer_sessions_for_session_except_preserves_target_binding() {
        let mut router = SessionRouter::new(PathBuf::from("/tmp/workspace"));
        router.upsert_peer_session(peer("agent:a:openclaw:feishu:private:source", "s1"));
        router.upsert_peer_session(peer("agent:a:openclaw:feishu:private:target", "s1"));
        router.upsert_peer_session(peer("agent:a:openclaw:feishu:private:other", "s2"));

        let removed = router.remove_peer_sessions_for_session_except(
            "s1",
            Some("agent:a:openclaw:feishu:private:target"),
        );

        assert_eq!(removed.len(), 1);
        assert_eq!(
            removed[0].session_key,
            "agent:a:openclaw:feishu:private:source"
        );
        assert!(router
            .peer_session_snapshot("agent:a:openclaw:feishu:private:target")
            .is_some());
        assert!(router
            .peer_session_snapshot("agent:a:openclaw:feishu:private:other")
            .is_some());
        assert!(router
            .peer_session_snapshot("agent:a:openclaw:feishu:private:source")
            .is_none());
    }

    #[test]
    fn remove_peer_sessions_for_session_without_keep_removes_all_matching_bindings() {
        let mut router = SessionRouter::new(PathBuf::from("/tmp/workspace"));
        router.upsert_peer_session(peer("agent:a:feishu:private:same-key", "s1"));
        router.upsert_peer_session(peer("agent:a:feishu:private:other", "s2"));

        let removed = router.remove_peer_sessions_for_session_except("s1", None);

        assert_eq!(removed.len(), 1);
        assert_eq!(removed[0].session_key, "agent:a:feishu:private:same-key");
        assert!(router
            .peer_session_snapshot("agent:a:feishu:private:same-key")
            .is_none());
        assert!(router
            .peer_session_snapshot("agent:a:feishu:private:other")
            .is_some());
    }

    #[test]
    fn new_binding_stage_is_lazy_and_exactly_rollbackable() {
        let session_key = "agent:a:feishu:private:user";
        let mut router = SessionRouter::new(PathBuf::from("/tmp/workspace"));
        let mut original = peer(session_key, "session-a");
        original.sidecar_port = 32100;
        original.message_count = 7;
        router.upsert_peer_session(original.clone());

        let transition = router.stage_new_session_binding(session_key).unwrap();
        let pending = router
            .peer_session_snapshot(session_key)
            .expect("pending binding");
        assert_ne!(pending.session_id, "session-a");
        assert_eq!(pending.sidecar_port, 0);
        assert_eq!(pending.message_count, 0);
        assert!(pending.metadata_birth_pending);
        assert!(!pending.metadata_indexed);

        assert!(router.rollback_peer_binding_transition(&transition));
        let restored = router
            .peer_session_snapshot(session_key)
            .expect("restored binding");
        assert_eq!(restored.session_id, original.session_id);
        assert_eq!(restored.sidecar_port, original.sidecar_port);
        assert_eq!(restored.message_count, original.message_count);
    }

    #[test]
    fn new_binding_stage_materializes_a_missing_peer_as_lazy_state() {
        let session_key = "agent:a:feishu:private:user";
        let mut router = SessionRouter::new(PathBuf::from("/tmp/workspace"));

        let transition = router.stage_new_session_binding(session_key).unwrap();
        let pending = router
            .peer_session_snapshot(session_key)
            .expect("new pending binding");
        assert_eq!(pending.session_id, transition.target_session_id());
        assert_eq!(pending.sidecar_port, 0);
        assert!(pending.metadata_birth_pending);
        assert!(!pending.metadata_indexed);

        assert!(router.rollback_peer_binding_transition(&transition));
        assert!(router.peer_session_snapshot(session_key).is_none());
    }

    #[test]
    fn stale_binding_transition_cannot_overwrite_a_newer_binding() {
        let session_key = "agent:a:feishu:private:user";
        let mut router = SessionRouter::new(PathBuf::from("/tmp/workspace"));
        router.upsert_peer_session(peer(session_key, "session-a"));
        let transition = router.stage_new_session_binding(session_key).unwrap();
        router.upsert_peer_session(peer(session_key, "session-c"));

        assert!(!router.rollback_peer_binding_transition(&transition));
        assert_eq!(
            router
                .peer_session_snapshot(session_key)
                .expect("newer binding")
                .session_id,
            "session-c"
        );
    }

    #[test]
    fn stale_terminal_cannot_materialize_the_binding_created_by_new() {
        let session_key = "agent:a:feishu:private:user";
        let mut router = SessionRouter::new(PathBuf::from("/tmp/workspace"));
        router.upsert_peer_session(peer(session_key, "session-a"));

        let transition = router.stage_new_session_binding(session_key).unwrap();
        let target = transition.target_session_id().to_string();

        assert!(!router.record_response_if_bound(session_key, "session-a"));
        let pending = router
            .peer_session_snapshot(session_key)
            .expect("pending binding");
        assert_eq!(pending.session_id, target);
        assert_eq!(pending.message_count, 0);
        assert!(pending.metadata_birth_pending);
        assert!(!pending.metadata_indexed);

        assert!(router.record_response_if_bound(session_key, &target));
        let materialized = router
            .peer_session_snapshot(session_key)
            .expect("materialized binding");
        assert_eq!(materialized.message_count, 1);
        assert!(!materialized.metadata_birth_pending);
        assert!(materialized.metadata_indexed);
    }

    #[test]
    fn metadata_birth_pending_is_consumed_after_first_enqueue() {
        let session_key = "agent:a:feishu:private:user";
        let mut router = SessionRouter::new(PathBuf::from("/tmp/workspace"));
        let info = EnsureSidecarInfo {
            channel_id: None,
            session_key: session_key.to_string(),
            session_id: "new-session".to_string(),
            workspace: PathBuf::from("/tmp/workspace"),
            workspace_snapshot: None,
            prev_count: 0,
            metadata_birth_pending: true,
            metadata_indexed: false,
            runtime_override: None,
            runtime_source_override: None,
        };

        router.commit_ensure_sidecar(session_key, &info, 1234);
        assert!(router.metadata_birth_pending(session_key));
        assert!(
            !router
                .peer_session_snapshot(session_key)
                .expect("peer session exists")
                .metadata_indexed
        );

        assert!(router.mark_metadata_birth_consumed_if_session(session_key, "new-session"));
        assert!(!router.metadata_birth_pending(session_key));
        assert!(
            router
                .peer_session_snapshot(session_key)
                .expect("peer session exists")
                .metadata_indexed
        );
    }

    #[test]
    fn stale_session_ack_cannot_consume_new_binding_birth_authority() {
        let session_key = "agent:a:feishu:private:user";
        let mut router = SessionRouter::new(PathBuf::from("/tmp/workspace"));
        let old_info = EnsureSidecarInfo {
            channel_id: None,
            session_key: session_key.to_string(),
            session_id: "session-a".to_string(),
            workspace: PathBuf::from("/tmp/workspace"),
            workspace_snapshot: None,
            prev_count: 0,
            metadata_birth_pending: true,
            metadata_indexed: false,
            runtime_override: None,
            runtime_source_override: None,
        };
        let new_info = EnsureSidecarInfo {
            channel_id: None,
            session_id: "session-b".to_string(),
            ..old_info.clone()
        };

        router.commit_ensure_sidecar(session_key, &old_info, 1234);
        router.commit_ensure_sidecar(session_key, &new_info, 5678);

        assert!(!router.mark_metadata_birth_consumed_if_session(session_key, "session-a"));
        let current = router
            .peer_session_snapshot(session_key)
            .expect("new binding should remain present");
        assert_eq!(current.session_id, "session-b");
        assert!(current.metadata_birth_pending);
        assert!(!current.metadata_indexed);

        assert!(router.mark_metadata_birth_consumed_if_session(session_key, "session-b"));
        assert!(!router.metadata_birth_pending(session_key));
    }

    #[test]
    fn active_session_restore_preserves_metadata_birth_pending() {
        let session_key = "agent:a:feishu:private:user";
        let mut router =
            SessionRouter::new_for_agent(PathBuf::from("/tmp/workspace"), "a".to_string());
        let mut pending = peer(session_key, "birth-pending-session");
        pending.metadata_birth_pending = true;
        pending.metadata_indexed = false;
        router.upsert_peer_session(pending);

        let active = router.active_sessions();
        assert_eq!(active.len(), 1);
        assert!(active[0].metadata_birth_pending);

        let mut restored =
            SessionRouter::new_for_agent(PathBuf::from("/tmp/workspace"), "a".to_string());
        restored.restore_sessions_with_metadata_lookup(&active, &HashSet::new(), |_| None);

        assert!(restored.metadata_birth_pending(session_key));
    }

    #[test]
    fn active_session_legacy_json_defaults_rotate_when_metadata_missing() {
        let session_key = "agent:a:feishu:private:user";
        let mut router =
            SessionRouter::new_for_agent(PathBuf::from("/tmp/workspace"), "a".to_string());
        router.upsert_peer_session(peer(session_key, "legacy-session"));

        let mut active = router.active_sessions();
        let mut legacy_value = serde_json::to_value(active.remove(0)).unwrap();
        legacy_value
            .as_object_mut()
            .expect("active session serializes as an object")
            .remove("metadataBirthPending");
        legacy_value
            .as_object_mut()
            .expect("active session serializes as an object")
            .remove("metadataIndexed");

        let restored_active: ImActiveSession = serde_json::from_value(legacy_value).unwrap();
        assert!(!restored_active.metadata_birth_pending);
        assert!(!restored_active.metadata_indexed);

        let mut restored =
            SessionRouter::new_for_agent(PathBuf::from("/tmp/workspace"), "a".to_string());
        restored.restore_sessions_with_metadata_lookup(&[restored_active], &HashSet::new(), |_| None);

        let restored_peer = restored
            .peer_session_snapshot(session_key)
            .expect("peer session exists");
        assert_ne!(restored_peer.session_id, "legacy-session");
        assert_eq!(restored_peer.message_count, 0);
        assert!(restored_peer.metadata_birth_pending);
        assert!(!restored_peer.metadata_indexed);
    }

    #[test]
    fn restored_peer_metadata_reconciles_with_session_index() {
        assert_eq!(
            reconcile_peer_metadata(false, true, true),
            PeerMetadataDisposition::Indexed,
        );
        assert_eq!(
            reconcile_peer_metadata(false, true, false),
            PeerMetadataDisposition::RotateStale,
        );
        assert_eq!(
            reconcile_peer_metadata(false, false, true),
            PeerMetadataDisposition::Indexed,
        );
        assert_eq!(
            reconcile_peer_metadata(true, false, false),
            PeerMetadataDisposition::BirthPending,
        );
        assert_eq!(
            reconcile_peer_metadata(false, false, false),
            PeerMetadataDisposition::RotateStale,
        );
    }

    #[test]
    fn restore_one_unresolved_peer_without_rotating_or_blocking_other_peers() {
        let mut router = SessionRouter::new_for_agent(PathBuf::from("/w"), "a".into());
        let key = |id: &str| format!("agent:a:feishu:private:{id}");
        for id in ["uncertain", "deleted", "present"] {
            router.upsert_peer_session(peer(&key(id), id));
        }
        let active = router.active_sessions();
        let mut restored = SessionRouter::new_for_agent(PathBuf::from("/w"), "a".into());
        restored.restore_sessions_with_metadata_lookup(&active, &HashSet::from(["uncertain".into()]), |id| {
            (id == "present").then(|| PathBuf::from("/original"))
        });
        let uncertain = restored.peer_session_snapshot(&key("uncertain")).unwrap();
        assert_eq!(uncertain.session_id, "uncertain");
        assert_eq!(uncertain.workspace_path, PathBuf::from("/tmp/workspace"));
        assert!(uncertain.metadata_indexed);
        assert_ne!(restored.peer_session_snapshot(&key("deleted")).unwrap().session_id, "deleted");
        assert_eq!(restored.peer_session_snapshot(&key("present")).unwrap().workspace_path, PathBuf::from("/original"));
    }

    #[test]
    fn restore_sessions_rotates_stale_indexed_peer_session() {
        let session_key = "agent:a:feishu:private:user";
        let mut router =
            SessionRouter::new_for_agent(PathBuf::from("/tmp/workspace"), "a".to_string());
        router.upsert_peer_session(peer(session_key, "deleted-after-indexed"));

        let active = router.active_sessions();
        let mut restored =
            SessionRouter::new_for_agent(PathBuf::from("/tmp/workspace"), "a".to_string());
        restored.restore_sessions_with_metadata_lookup(&active, &HashSet::new(), |_| None);

        let restored_peer = restored
            .peer_session_snapshot(session_key)
            .expect("peer session exists");
        assert_ne!(restored_peer.session_id, "deleted-after-indexed");
        assert_eq!(restored_peer.message_count, 0);
        assert!(restored_peer.metadata_birth_pending);
        assert!(!restored_peer.metadata_indexed);
    }

    #[tokio::test]
    async fn accepted_unpublished_peer_keeps_its_owned_identity_on_next_ingress() {
        for owner in [
            SidecarOwner::Agent("peer-v2".into()),
            SidecarOwner::Companion("floating-ball".into()),
        ] {
            let session_id = format!("unpublished-{}", uuid::Uuid::new_v4());
            let mut router = SessionRouter::new(PathBuf::from("/synthetic"));
            let mut binding = peer("peer-v2", &session_id);
            binding.sidecar_port = 0; // A stale port cache must not rotate a live identity.
            binding.metadata_birth_pending = true;
            binding.metadata_indexed = false;
            router.upsert_peer_session(binding);
            router.mark_metadata_birth_consumed_if_session("peer-v2", &session_id);
            let manager = Arc::new(Mutex::new(SidecarManager::new()));
            manager
                .lock()
                .unwrap()
                .insert_test_ready_frontend_sidecar(&session_id, 1234, owner);
            let EnsureSidecarPrep::NeedCreate(info) =
                router.prepare_ensure_sidecar("peer-v2", &manager).await
            else {
                panic!("stale port cache must go through authoritative ensure");
            };
            assert_eq!(info.session_id, session_id);
            assert!(
                !info.metadata_birth_pending,
                "ordinary continuation cannot mint the Session again"
            );
        }
    }

    #[tokio::test]
    async fn reset_path_rotates_stale_indexed_peer_before_freeze() {
        if !crate::session_index::run_in_empty_profile() {
            return;
        }
        let session_key = "agent:a:feishu:private:user";
        let mut router =
            SessionRouter::new_for_agent(PathBuf::from("/tmp/workspace"), "a".to_string());
        let mut stale = peer(session_key, "deleted-before-new-command");
        stale.message_count = 3;
        stale.metadata_birth_pending = false;
        stale.metadata_indexed = true;
        router.upsert_peer_session(stale);
        let manager = Arc::new(Mutex::new(SidecarManager::new()));

        let dir = crate::app_dirs::myagents_data_dir()
            .unwrap()
            .join(crate::session_index::DIRECTORY);
        std::fs::rename(dir.join("identity"), dir.join("disabled")).unwrap();
        assert!(router
            .reconcile_peer_session_metadata_before_use(session_key, &manager)
            .await
            .is_err());
        let unchanged = router.peer_session_snapshot(session_key).unwrap();
        assert_eq!(unchanged.session_id, "deleted-before-new-command");
        assert!(unchanged.metadata_indexed);
        std::fs::rename(dir.join("disabled"), dir.join("identity")).unwrap();

        router
            .reconcile_peer_session_metadata_before_use(session_key, &manager)
            .await
            .unwrap();

        let reconciled = router
            .peer_session_snapshot(session_key)
            .expect("peer session remains bound after stale rotation");
        assert_ne!(reconciled.session_id, "deleted-before-new-command");
        assert_eq!(reconciled.sidecar_port, 0);
        assert_eq!(reconciled.message_count, 0);
        assert!(reconciled.metadata_birth_pending);
        assert!(!reconciled.metadata_indexed);
    }

    #[test]
    fn binding_rotation_classifies_stale_metadata_without_mutating_the_source_binding() {
        let session_key = "agent:a:feishu:private:user";
        let mut router =
            SessionRouter::new_for_agent(PathBuf::from("/tmp/workspace"), "a".to_string());
        let mut stale = peer(session_key, "deleted-before-new-command");
        stale.sidecar_port = 32100;
        stale.message_count = 3;
        stale.metadata_birth_pending = false;
        stale.metadata_indexed = true;
        router.upsert_peer_session(stale.clone());

        let disposition = router
            .classify_peer_session_metadata_for_binding_rotation_with_lookup(session_key, |_| {
                Ok(false)
            })
            .unwrap()
            .expect("peer binding exists");

        assert_eq!(disposition, PeerMetadataDisposition::RotateStale);
        let source_after_classification = router
            .peer_session_snapshot(session_key)
            .expect("classification must keep the source binding");
        assert_eq!(source_after_classification.session_id, stale.session_id);
        assert_eq!(source_after_classification.sidecar_port, stale.sidecar_port);
        assert_eq!(
            source_after_classification.message_count,
            stale.message_count
        );
        assert_eq!(
            source_after_classification.metadata_birth_pending,
            stale.metadata_birth_pending,
        );
        assert_eq!(
            source_after_classification.metadata_indexed,
            stale.metadata_indexed,
        );
    }

    #[test]
    fn binding_rotation_freezes_only_sources_owned_by_session_store() {
        assert!(peer_binding_source_requires_freeze(Some(
            PeerMetadataDisposition::Indexed,
        )));
        assert!(!peer_binding_source_requires_freeze(Some(
            PeerMetadataDisposition::BirthPending,
        )));
        assert!(!peer_binding_source_requires_freeze(Some(
            PeerMetadataDisposition::RotateStale,
        )));
        assert!(!peer_binding_source_requires_freeze(None));
    }

    #[test]
    fn restore_sessions_promotes_legacy_indexed_peer_sessions() {
        let session_key = "agent:a:feishu:private:user";
        let mut router =
            SessionRouter::new_for_agent(PathBuf::from("/tmp/workspace"), "a".to_string());
        router.upsert_peer_session(peer(session_key, "legacy-present"));

        let mut active = router.active_sessions();
        active[0].metadata_indexed = false;

        let mut restored =
            SessionRouter::new_for_agent(PathBuf::from("/tmp/workspace"), "a".to_string());
        restored.restore_sessions_with_metadata_lookup(&active, &HashSet::new(), |sid| {
            (sid == "legacy-present").then(|| PathBuf::from("/tmp/workspace"))
        });

        assert!(
            restored
                .peer_session_snapshot(session_key)
                .expect("peer session exists")
                .metadata_indexed
        );
    }

    #[test]
    fn restore_sessions_clears_birth_pending_when_metadata_exists() {
        let session_key = "agent:a:feishu:private:user";
        let mut router =
            SessionRouter::new_for_agent(PathBuf::from("/tmp/workspace"), "a".to_string());
        let mut pending = peer(session_key, "legacy-present");
        pending.metadata_birth_pending = true;
        pending.metadata_indexed = false;
        router.upsert_peer_session(pending);

        let active = router.active_sessions();
        let mut restored =
            SessionRouter::new_for_agent(PathBuf::from("/tmp/workspace"), "a".to_string());
        restored.restore_sessions_with_metadata_lookup(&active, &HashSet::new(), |sid| {
            (sid == "legacy-present").then(|| PathBuf::from("/tmp/workspace"))
        });

        let restored_peer = restored
            .peer_session_snapshot(session_key)
            .expect("peer session exists");
        assert!(!restored_peer.metadata_birth_pending);
        assert!(restored_peer.metadata_indexed);
    }
    #[test]
    fn primary_rebind_keeps_observed_private_activity() {
        let key = "agent:a:feishu:private:member";
        let workspace = PathBuf::from("/tmp/workspace");
        let mut router = SessionRouter::new_for_agent(workspace, "a".into());
        router.upsert_peer_session(peer(key, "ordinary"));
        let activity = chrono::Utc::now() - chrono::Duration::hours(2);
        let mut previous = router.active_sessions();
        previous[0].message_count = 1;
        previous[0].last_active = activity.to_rfc3339();
        router.restore_sessions_with_metadata_lookup(&previous, &HashSet::new(), |_| {
            Some(PathBuf::from("/tmp/workspace"))
        });

        router.stage_primary_session_binding(key, "main", None);
        router.remove_exact_peer_session(key, "main");
        router.stage_primary_session_binding(key, "main", None);
        let history = router.peer_history();
        assert_eq!(history[0].last_active, Some(activity));
        assert!(router.get_peer_session(key).unwrap().last_active.elapsed() > Duration::from_secs(7190));
        assert_eq!(router.get_peer_session(key).unwrap().message_count, 0);
    }

    #[test]
    fn restore_combines_legacy_and_canonical_peer_history() {
        let mut router = SessionRouter::new_for_agent(PathBuf::from("/tmp/workspace"), "a".into());
        let history = serde_json::from_value(serde_json::json!([
            {
                "sessionKey":"agent:a:telegram:private:u", "sourceType":"private", "sourceId":"u",
                "workspacePath":"/tmp/workspace", "lastActive":"2026-12-06T10:00:00Z",
                "sessionIds":["initial", "rotated"],
            },
            {
                "sessionKey":"im:telegram:private:u", "sourceType":"private", "sourceId":"u",
                "workspacePath":"/tmp/workspace", "lastActive":"2026-12-06T09:00:00Z",
                "sessionIds":["initial", "legacy-only"],
            },
        ])).unwrap();
        router.restore_peer_history(history);
        let rows = router.peer_history();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].session_key, "agent:a:telegram:private:u");
        assert_eq!(rows[0].session_ids, ["initial", "rotated", "legacy-only"]);
        assert_eq!(rows[0].last_active.unwrap().to_rfc3339(), "2026-12-06T10:00:00+00:00");
        let active = ["agent:a:telegram:private:u", "im:telegram:private:u"]
            .into_iter().enumerate().map(|(index, key)| serde_json::from_value(serde_json::json!({
                "sessionKey": key, "sessionId": format!("active-{index}"), "sourceType": "private",
                "sourceId": "u", "workspacePath": "/tmp/workspace", "messageCount": 1,
                "metadataIndexed": true, "lastActive": "2026-12-06T11:00:00Z",
            })).unwrap()).collect::<Vec<_>>();
        router.restore_sessions_with_metadata_lookup(&active, &HashSet::new(), |_| {
            Some(PathBuf::from("/tmp/workspace"))
        });
        let restored = router.peer_history();
        assert_eq!(restored.len(), 1);
        assert_eq!(restored[0].session_ids, ["initial", "rotated", "legacy-only", "active-0", "active-1"]);
        assert_eq!(router.get_peer_session("agent:a:telegram:private:u").unwrap().session_id, "active-0");
    }

    #[test]
    fn peer_history_survives_rotation_removal_and_restore_without_changing_current() {
        let key = "agent:a:feishu:group:team";
        let mut router = SessionRouter::new_for_agent(PathBuf::from("/tmp/workspace"), "a".into());
        router.upsert_peer_session(peer(key, "session-a"));
        router.upsert_peer_session(peer(key, "session-b"));
        let history = router.peer_history();
        assert_eq!(history[0].session_ids, vec!["session-a", "session-b"]);
        router.remove_peer_sessions_for_session_except("session-b", None);
        assert!(!router.has_peer_session(key));
        assert_eq!(router.peer_history()[0].session_ids, history[0].session_ids);
        let wire = serde_json::to_string(&router.peer_history()).unwrap();
        let mut restored =
            SessionRouter::new_for_agent(PathBuf::from("/tmp/workspace"), "a".into());
        restored.restore_peer_history(serde_json::from_str(&wire).unwrap());
        assert!(restored.knows_peer(key));
        assert!(!restored.has_peer_session(key));
        assert_eq!(
            restored.peer_history()[0].session_ids,
            history[0].session_ids
        );
    }

    #[test]
    fn rollback_does_not_publish_an_uncommitted_target_as_history() {
        let key = "agent:a:feishu:private:member";
        let mut router = SessionRouter::new_for_agent(PathBuf::from("/tmp/workspace"), "a".into());
        router.upsert_peer_session(peer(key, "session-a"));
        let transition = router.stage_materialized_session_binding(key, "uncommitted");
        assert!(router.rollback_peer_binding_transition(&transition));
        assert_eq!(router.peer_history()[0].session_ids, vec!["session-a"]);
        assert_eq!(
            router.peer_session_snapshot(key).unwrap().session_id,
            "session-a"
        );
    }
}
