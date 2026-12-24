//! One App-owned device connector. Every async job belongs to this connection
//! identity lifetime. Socket jobs end on disconnect; negotiated returns remain
//! bounded in App memory until ACK, expiry, or an auth/exit boundary. Neither a Tab nor a Session owns its lifetime.
use super::account::NetworkAccountSession;
use super::calls::{CallableAgent, Calls};
use super::catalog::read_local_catalog;
use super::commands::MetadataRequest;
use super::identity::NetworkIdentity;
use super::incoming::{error_outcome, Admission, Incoming};
use super::local_owner;
use super::memory::{measure, Allocation, MemoryBudget};
use super::pairs::{Offer, Pairs, VerifiedOffer};
use super::policy::{hydrate, LocalPolicy};
use super::returns::{Callback, ReturnAdmission, ReturnIntent, SourceReturns, TargetReturns};
use super::transport::{NetworkRoute, NetworkSocket, NetworkTransport};
use super::NetworkError;
use crate::sidecar::ManagedSidecarManager;
use crate::ulog_warn;
use futures_util::{future::BoxFuture, stream::FuturesUnordered, FutureExt, SinkExt, StreamExt};
use myagents_agent_network_protocol::{
    budget, BusinessObject, CatalogSnapshot, ClientEnvelope, ClientMessage, ConnectionScope,
    DeviceScope, Outcome, PreviousConnection, ServerEnvelope, ServerMessage, SourceRequest,
    VerifiedCaller,
};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};
use tokio::sync::{mpsc, oneshot, watch, Notify};
use tokio_tungstenite::tungstenite::Message;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NetworkSnapshot {
    pub state: &'static str,
    pub principal_id: Option<String>,
    pub network_id: Option<String>,
    pub device_name: Option<String>,
    pub error: Option<NetworkError>,
    pub revision: u64,
    pub auth_generation: u64,
    pub connection_id: String,
}
struct MetadataCommand {
    generation: u64,
    request: MetadataRequest,
    reply: oneshot::Sender<Result<Value, NetworkError>>,
}
struct RpcCommand {
    allocation: Allocation,
    generation: u64,
    request: SourceRequest,
    caller: VerifiedCaller,
    return_scope: Option<String>,
    queued_at: Instant,
    reply: Option<oneshot::Sender<Result<super::calls::CallResult, NetworkError>>>,
}
struct WatchesCommand {
    generation: u64,
    source_session: String,
    cancel: Option<String>,
    all: bool,
    reply: oneshot::Sender<Result<Value, NetworkError>>,
}
enum Command {
    Watches(WatchesCommand),
    Metadata(MetadataCommand),
    Rpc(RpcCommand),
    Return { generation: u64, callback: Callback },
}
impl Command {
    fn reject(self, error: NetworkError) {
        match self {
            Self::Watches(command) => {
                let _ = command.reply.send(Err(error));
            }
            Self::Return { callback, .. } => {
                let _ = callback.reply.send(Err(error));
            }
            Self::Metadata(command) => {
                let _ = command.reply.send(Err(error));
            }
            Self::Rpc(mut command) => {
                if let Some(reply) = command.reply.take() {
                    let _ = reply.send(Err(error));
                }
            }
        }
    }
}
#[derive(Clone, Copy)]
struct Boundary {
    generation: u64,
    auth_generation: u64,
    suspended: bool,
    shutdown: bool,
}
pub(crate) struct AgentNetwork {
    pub(crate) connection_id: String,
    account: Option<NetworkAccountSession>,
    memory: MemoryBudget,
    snapshot: Mutex<NetworkSnapshot>,
    boundary: watch::Sender<Boundary>,
    catalog_changed: Arc<Notify>,
    commands: mpsc::Sender<Command>,
    receiver: Mutex<Option<mpsc::Receiver<Command>>>,
}
pub(crate) type ManagedConnection = Arc<AgentNetwork>;
pub(crate) use super::registry::ManagedAgentNetwork;
impl AgentNetwork {
    pub(crate) fn new(
        connection_id: String,
        account: Option<NetworkAccountSession>,
        memory: MemoryBudget,
    ) -> ManagedConnection {
        Self::with_generation(connection_id, account, memory, 0)
    }
    pub(crate) fn with_generation(
        connection_id: String,
        account: Option<NetworkAccountSession>,
        memory: MemoryBudget,
        seed: u64,
    ) -> ManagedConnection {
        let (boundary, _) = watch::channel(Boundary {
            generation: seed,
            auth_generation: seed,
            suspended: false,
            shutdown: false,
        });
        let (commands, receiver) = mpsc::channel(budget("pending"));
        Arc::new(Self {
            connection_id,
            account,
            memory,
            snapshot: Mutex::new(NetworkSnapshot {
                state: "signedOut",
                principal_id: None,
                network_id: None,
                device_name: None,
                error: None,
                revision: 0,
                auth_generation: seed,
                connection_id: String::new(),
            }),
            boundary,
            catalog_changed: Arc::new(Notify::new()),
            commands,
            receiver: Mutex::new(Some(receiver)),
        })
    }
    pub(crate) fn snapshot(&self) -> NetworkSnapshot {
        let mut snapshot = self
            .snapshot
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone();
        snapshot.connection_id = self.connection_id.clone();
        snapshot
    }
    fn publish<R: tauri::Runtime>(
        &self,
        app: &tauri::AppHandle<R>,
        generation: u64,
        mut snapshot: NetworkSnapshot,
    ) {
        {
            let mut current = self
                .snapshot
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if self.boundary.borrow().generation != generation {
                return;
            }
            snapshot.connection_id = self.connection_id.clone();
            snapshot.revision = current.revision.saturating_add(1);
            snapshot.auth_generation = self.boundary.borrow().auth_generation;
            *current = snapshot.clone();
        }
        let _ = app.emit("agent-network:changed", snapshot);
    }
    pub(crate) fn auth_boundary<R: tauri::Runtime>(&self, app: &tauri::AppHandle<R>) {
        let snapshot = {
            let mut current = self
                .snapshot
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            self.boundary.send_modify(|value| {
                value.generation = value.generation.saturating_add(1);
                value.auth_generation = value.auth_generation.saturating_add(1);
            });
            let snapshot = NetworkSnapshot {
                state: "signedOut",
                principal_id: None,
                network_id: None,
                device_name: None,
                error: None,
                revision: current.revision.saturating_add(1),
                auth_generation: self.boundary.borrow().auth_generation,
                connection_id: self.connection_id.clone(),
            };
            *current = snapshot.clone();
            snapshot
        };
        let _ = app.emit("agent-network:changed", snapshot);
    }
    pub(crate) fn power_boundary(&self, app: &tauri::AppHandle, suspended: bool) {
        let snapshot = {
            let mut current = self
                .snapshot
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            self.boundary.send_modify(|value| {
                value.generation = value.generation.saturating_add(1);
                value.suspended = suspended;
            });
            current.state = "disconnected";
            current.device_name = None;
            current.error = Some(NetworkError::new("NETWORK_POWER_BOUNDARY"));
            current.revision = current.revision.saturating_add(1);
            current.clone()
        };
        let _ = app.emit("agent-network:changed", snapshot);
    }
    pub(crate) fn deactivate(&self) {
        if let Some(NetworkAccountSession::Selfhost(account)) = &self.account {
            account.active.store(false, Ordering::Release);
        }
        self.stop();
    }
    pub(crate) fn stop(&self) {
        self.boundary.send_modify(|value| {
            value.generation = value.generation.saturating_add(1);
            value.shutdown = true;
        });
    }
    pub(crate) async fn request(&self, request: MetadataRequest) -> Result<Value, NetworkError> {
        // Validate before queueing, and keep the queued payload metadata-only.
        let mutation = request.body()?.is_some();
        if self.snapshot().state != "ready" {
            return Err(NetworkError::new("CONNECTOR_NOT_READY"));
        }
        let phase = *self.boundary.borrow();
        let generation = phase.generation;
        let (reply, response) = oneshot::channel();
        self.commands
            .try_send(Command::Metadata(MetadataCommand {
                generation,
                request,
                reply,
            }))
            .map_err(|_| NetworkError::new("NETWORK_REQUEST_CAPACITY"))?;
        // After queue handoff, timeout or a dropped connection future cannot
        // prove a settings write failed. Reads have no uncertain save outcome.
        // A power/transport boundary also cannot prove an account change.
        let lost = || {
            metadata_response_lost(
                mutation,
                self.boundary.borrow().auth_generation != phase.auth_generation,
            )
        };
        tokio::time::timeout(Duration::from_secs(35), response)
            .await
            .map_err(|_| lost())?
            .map_err(|_| lost())?
    }
    pub(crate) async fn return_event(
        &self,
        target_session: String,
        reference: crate::inbox::types::NetworkReturnReference,
        event: Value,
    ) -> Result<myagents_agent_network_protocol::ReturnSettlement, NetworkError> {
        // The App return owner accepts an existing terminal callback while the
        // transport reconnects. It still validates the original opaque route.
        let bytes = measure(&event)?.0;
        if bytes > budget("objectBytes") {
            return Err(NetworkError::new("MESSAGE_TOO_LARGE"));
        }
        let allocation = self
            .memory
            .reserve(bytes.saturating_mul(2) + budget("controlBytes"))?;
        let (reply, response) = oneshot::channel();
        self.commands
            .try_send(Command::Return {
                generation: self.generation(),
                callback: Callback {
                    target_session,
                    reference,
                    event,
                    reply,
                    queued_at: Instant::now(),
                    allocation: Some(allocation),
                },
            })
            .map_err(|_| NetworkError::new("NETWORK_REQUEST_CAPACITY"))?;
        tokio::time::timeout(Duration::from_secs(31), response)
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or(Ok(
                myagents_agent_network_protocol::ReturnSettlement::Unconfirmed,
            ))
    }
    pub(crate) async fn watches(
        &self,
        source_session: String,
        cancel: Option<String>,
        all: bool,
        generation: u64,
    ) -> Result<Value, NetworkError> {
        if self.generation() != generation {
            return Err(NetworkError::new("ACCOUNT_BINDING_CHANGED"));
        }
        // Registrations live only in the current ready connection. No replay.
        if self.snapshot().state != "ready" {
            return Ok(serde_json::json!({"watches":[]}));
        }
        let (reply, response) = oneshot::channel();
        self.commands
            .try_send(Command::Watches(WatchesCommand {
                generation,
                source_session,
                cancel,
                all,
                reply,
            }))
            .map_err(|_| NetworkError::new("NETWORK_REQUEST_CAPACITY"))?;
        tokio::time::timeout(Duration::from_secs(10), response)
            .await
            .map_err(|_| NetworkError::new("NETWORK_QUERY_FAILED"))?
            .map_err(|_| NetworkError::new("NETWORK_QUERY_FAILED"))?
    }
    pub(crate) fn generation(&self) -> u64 {
        self.boundary.borrow().generation
    }
    pub(crate) fn catalog_changed(&self) {
        self.catalog_changed.notify_one();
    }
    pub(crate) fn memory_budget(&self) -> MemoryBudget {
        self.memory.clone()
    }
    pub(crate) fn reserve_payload(
        &self,
        value: &impl Serialize,
    ) -> Result<Allocation, NetworkError> {
        let bytes = measure(value)?.0;
        if bytes > budget("objectBytes") {
            return Err(NetworkError::new("MESSAGE_TOO_LARGE"));
        }
        self.memory
            .reserve(bytes.saturating_mul(2) + budget("controlBytes"))
    }
    pub(crate) async fn invoke(
        &self,
        request: SourceRequest,
        caller: VerifiedCaller,
        return_scope: Option<String>,
        queued_at: Instant,
        generation: u64,
        allocation: Allocation,
    ) -> Result<super::calls::CallResult, NetworkError> {
        let request = SourceRequest::parse(
            serde_json::to_value(request).map_err(|_| NetworkError::new("PROTOCOL_INVALID"))?,
        )
        .map_err(|_| NetworkError::new("PROTOCOL_INVALID"))?;
        request
            .bind("scope-validation", &caller)
            .map_err(|_| NetworkError::new("EXTERNAL_CLI_CAPABILITY_NOT_OPEN"))?;
        if self.generation() != generation {
            return Err(NetworkError::new("ACCOUNT_BINDING_CHANGED"));
        }
        if self.snapshot().state != "ready" {
            return Err(NetworkError::new("CONNECTOR_NOT_READY"));
        }
        let deadline =
            myagents_agent_network_protocol::remote_deadline(request.method(), "connector")
                .expect("closed operation");
        let admission = matches!(request.method(), "session.start" | "session.send");
        let details =
            serde_json::json!({"requestId":request.request_id,"selector":request.selector});
        let (reply, response) = oneshot::channel();
        let remaining = Duration::from_millis(deadline)
            .checked_sub(queued_at.elapsed())
            .ok_or_else(|| NetworkError::new("NETWORK_REQUEST_NOT_SENT"))?;
        self.commands
            .try_send(Command::Rpc(RpcCommand {
                generation,
                allocation,
                request,
                caller,
                return_scope,
                queued_at,
                reply: Some(reply),
            }))
            .map_err(|_| NetworkError::new("NETWORK_REQUEST_CAPACITY"))?;
        tokio::time::timeout(remaining + Duration::from_secs(2), response)
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or_else(|| {
                let mut error = NetworkError::new(if admission {
                    "ADMISSION_UNCONFIRMED"
                } else {
                    "NETWORK_QUERY_FAILED"
                });
                error.details = Some(details);
                Err(error)
            })
    }
}
pub(crate) fn auth_boundary_changed<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    if let Some(owner) = app.try_state::<ManagedAgentNetwork>() {
        owner.auth_boundary(app);
    }
}
/// Logical return state belongs to this App identity, across socket attempts.
struct ReturnState {
    source: SourceReturns,
    target: TargetReturns,
    work: FuturesUnordered<BoxFuture<'static, Work>>,
    allocation: Option<Allocation>,
}
impl ReturnState {
    fn offline_command(&mut self, command: Command, generation: u64) {
        match command {
            Command::Return {
                generation: current,
                callback,
            } if current == generation => {
                if let Err((callback, error)) = self.target.enqueue(callback, self.source.bytes()) {
                    let _ = callback.reply.send(Err(error));
                }
            }
            other => other.reject(NetworkError::new("CONNECTOR_NOT_READY")),
        }
    }
    fn maintain(&mut self, app: &tauri::AppHandle, manager: &ManagedSidecarManager) {
        self.source.expire();
        self.target.expire();
        deliver_unavailable(app, manager, &mut self.source);
        self.release_unused();
    }
    fn release_unused(&mut self) {
        if self.source.bytes() == 0 && self.target.bytes() == 0 && self.work.is_empty() {
            self.allocation = None;
        }
    }
}
pub(crate) fn start(
    app: tauri::AppHandle,
    owner: ManagedConnection,
    manager: ManagedSidecarManager,
) {
    let mut receiver = owner
        .receiver
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .take()
        .expect("Agent Network owner starts once");
    tauri::async_runtime::spawn(async move {
        let mut boundary = owner.boundary.subscribe();
        let mut previous: Option<(String, PreviousConnection)> = None;
        let mut renewed: Option<NetworkIdentity> = None;
        let mut reconnect = super::reconnect::ReconnectBackoff::default();
        let mut returns = ReturnState {
            source: SourceReturns::default(),
            target: TargetReturns::new(manager.clone(), owner.connection_id.clone()),
            work: FuturesUnordered::new(),
            allocation: None,
        };
        let mut auth_generation = boundary.borrow().auth_generation;
        loop {
            returns.release_unused();
            let phase = *boundary.borrow_and_update();
            if phase.auth_generation != auth_generation || phase.shutdown {
                returns.source.invalidate("ACCOUNT_BINDING_CHANGED");
                returns.target.invalidate("ACCOUNT_BINDING_CHANGED");
                returns.work.clear();
                auth_generation = phase.auth_generation;
                previous = None;
                renewed = None;
                reconnect.reset();
                deliver_unavailable(&app, &manager, &mut returns.source);
            }
            if phase.shutdown {
                break;
            }
            if phase.suspended {
                offline_returns(
                    &app,
                    &owner,
                    &manager,
                    &mut receiver,
                    &mut boundary,
                    &mut returns,
                    Duration::from_secs(1),
                )
                .await;
                continue;
            }
            let failure = match owner
                .account
                .clone()
                .map(Ok)
                .unwrap_or_else(NetworkAccountSession::capture)
            {
                Ok(account) => {
                    let principal = account.principal_id().ok().map(str::to_owned);
                    let binding = account.binding_id().to_owned();
                    let last = owner.snapshot();
                    owner.publish(
                        &app,
                        phase.generation,
                        NetworkSnapshot {
                            state: "connecting",
                            principal_id: principal.clone(),
                            network_id: None,
                            device_name: None,
                            error: last.error.filter(|e| {
                                last.auth_generation == phase.auth_generation
                                    && last.principal_id == principal
                                    && last.state == "disconnected"
                                    && e.stage.is_some()
                            }),
                            revision: 0,
                            auth_generation: 0,
                            connection_id: String::new(),
                        },
                    );
                    let prior = previous
                        .as_ref()
                        .filter(|(old, _)| *old == binding)
                        .map(|(_, value)| value.clone());
                    let result = {
                        let attempt = connect(
                            &app,
                            &owner,
                            &manager,
                            &mut receiver,
                            account,
                            phase.generation,
                            prior,
                            &mut previous,
                            renewed.take(),
                            &mut reconnect,
                            &mut returns,
                        );
                        tokio::pin!(attempt);
                        tokio::select! { biased;
                            _ = boundary.changed() => None,

                            result = &mut attempt => Some(result),
                        }
                    };
                    returns.source.disconnected();
                    returns.target.disconnected();
                    deliver_unavailable(&app, &manager, &mut returns.source);
                    let Some(result) = result else {
                        reconnect.reset();
                        renewed = None;
                        continue;
                    };
                    let error = match result {
                        Ok(identity) => {
                            reconnect.reset();
                            renewed = Some(identity);
                            continue;
                        }
                        Err(error) => {
                            if matches!(
                                error.code.as_str(),
                                "ACCOUNT_BINDING_CHANGED"
                                    | "ACCOUNT_AUTH_REVOKED"
                                    | "DEVICE_REVOKED"
                                    | "DEVICE_KEY_BINDING_MISMATCH"
                                    | "NETWORK_TRUST_CHANGED"
                                    | "SPACE_REAUTH_REQUIRED"
                            ) {
                                returns.source.invalidate(&error.code);
                                returns.target.invalidate(&error.code);
                                returns.work.clear();
                                deliver_unavailable(&app, &manager, &mut returns.source);
                            }
                            // A ready connection is a successful recovery, even
                            // if its eventual disconnect returned an error.
                            if owner.snapshot().state == "ready" {
                                reconnect.reset();
                                error.at_stage("connected")
                            } else {
                                error.at_stage("ready")
                            }
                        }
                    };
                    owner.publish(
                        &app,
                        phase.generation,
                        NetworkSnapshot {
                            state: "disconnected",
                            principal_id: principal,
                            network_id: None,
                            device_name: None,
                            error: Some(error.clone()),
                            revision: 0,
                            auth_generation: 0,
                            connection_id: String::new(),
                        },
                    );
                    error
                }
                Err(error) => {
                    let error = error.at_stage("account");
                    owner.publish(
                        &app,
                        phase.generation,
                        NetworkSnapshot {
                            state: if error.code == "SPACE_REAUTH_REQUIRED" {
                                "signedOut"
                            } else {
                                "unavailable"
                            },
                            principal_id: None,
                            network_id: None,
                            device_name: None,
                            error: Some(error.clone()),
                            revision: 0,
                            auth_generation: 0,
                            connection_id: String::new(),
                        },
                    );
                    error
                }
            };
            let random = uuid::Uuid::new_v4();
            let jitter = u16::from_le_bytes([random.as_bytes()[0], random.as_bytes()[1]]);
            let delay = reconnect.next(jitter, &failure);
            offline_returns(
                &app,
                &owner,
                &manager,
                &mut receiver,
                &mut boundary,
                &mut returns,
                delay,
            )
            .await;
        }
    });
}
fn settle_owner_work(work: Work, source: &mut SourceReturns, target: &mut TargetReturns) {
    if let Work::Executed {
        op_id,
        return_route_id: Some(_),
        ..
    } = &work
    {
        target.cancel(op_id);
    }
    if let Work::Returned {
        op_id,
        event_id,
        settlement,
        ..
    } = work
    {
        let _ = source.finish(&op_id, &event_id, settlement);
    }
}
fn deliver_unavailable(
    app: &tauri::AppHandle,
    manager: &ManagedSidecarManager,
    source: &mut SourceReturns,
) {
    for (intent, reason) in source.take_unavailable() {
        let app = app.clone();
        let manager = manager.clone();
        tauri::async_runtime::spawn(async move {
            local_owner::deliver_return_unavailable(&app, &manager, intent, &reason).await;
        });
    }
}
async fn offline_returns(
    app: &tauri::AppHandle,
    owner: &ManagedConnection,
    manager: &ManagedSidecarManager,
    commands: &mut mpsc::Receiver<Command>,
    boundary: &mut watch::Receiver<Boundary>,
    returns: &mut ReturnState,
    delay: Duration,
) {
    let until = tokio::time::Instant::now() + delay;
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    loop {
        tokio::select! { biased;
            _ = boundary.changed() => break,
            _ = tokio::time::sleep_until(until) => break,
            Some(completed) = returns.work.next(), if !returns.work.is_empty() => settle_owner_work(completed, &mut returns.source, &mut returns.target),
            Some(command) = commands.recv() => returns.offline_command(command, owner.generation()),
            _ = tick.tick() => returns.maintain(app, manager),
        }
    }
}
async fn send(socket: &mut NetworkSocket, message: ClientMessage) -> Result<String, NetworkError> {
    let control_id = uuid::Uuid::new_v4().to_string();
    send_control(socket, control_id.clone(), message).await?;
    Ok(control_id)
}
async fn send_control(
    socket: &mut NetworkSocket,
    control_id: String,
    message: ClientMessage,
) -> Result<(), NetworkError> {
    let bytes = ClientEnvelope {
        version: 1,
        control_id: control_id.clone(),
        message,
    }
    .encode()
    .map_err(|_| NetworkError::new("CONTROL_INVALID"))?;
    let text = String::from_utf8(bytes).map_err(|_| NetworkError::new("CONTROL_INVALID"))?;
    tokio::time::timeout(
        Duration::from_millis(budget("backpressureMs") as u64),
        socket.send(Message::Text(text)),
    )
    .await
    .map_err(|_| NetworkError::new("NETWORK_BACKPRESSURE"))?
    .map_err(|_| NetworkError::new("NETWORK_CONNECTION_CLOSED"))?;
    Ok(())
}
async fn initial_hello<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(
    socket: &mut tokio_tungstenite::WebSocketStream<S>,
    expected: &super::crypto::KeyScope,
) -> Result<(ConnectionScope, DeviceScope, PreviousConnection), NetworkError> {
    let read = async {
        let mut announced = None;
        loop {
            match socket.next().await {
                Some(Ok(Message::Ping(bytes))) => socket
                    .send(Message::Pong(bytes))
                    .await
                    .map_err(|_| NetworkError::new("NETWORK_CONNECTION_CLOSED"))?,
                Some(Ok(Message::Text(text))) => {
                    let envelope = ServerEnvelope::parse(text.as_bytes())
                        .map_err(|_| NetworkError::new("CONTROL_INVALID"))?;
                    // The relay broadcasts changes to every attached socket, including
                    // those still awaiting hello. Initial hydration reads fresh state.
                    if let Some(scope) = envelope.message.scope() {
                        if scope.service_id != expected.service_id
                            || announced.as_ref().is_some_and(|first| first != scope)
                        {
                            return Err(NetworkError::new("CONTROL_SCOPE_MISMATCH"));
                        }
                    }
                    return match envelope.message {
                        ServerMessage::Changed { scope, .. } => {
                            announced = Some(scope);
                            continue;
                        }
                        ServerMessage::Hello {
                            scope,
                            identity: local,
                            connector_nonce,
                            ..
                        } if local.service_id == scope.service_id
                            && local.network_id == scope.network_id
                            && local.environment == expected.environment
                            && local.principal_id == expected.principal_id
                            && local.device_id == expected.device_id
                            && local.key_generation == expected.key_generation =>
                        {
                            let previous = PreviousConnection {
                                connection_epoch: scope.connection_epoch.clone(),
                                connector_nonce,
                            };
                            Ok((scope, local, previous))
                        }
                        ServerMessage::Error { code, .. } => Err(NetworkError::cloud(&code, 400)),
                        _ => Err(NetworkError::new("CONTROL_SCOPE_MISMATCH")),
                    };
                }
                _ => return Err(NetworkError::new("NETWORK_CONNECTION_CLOSED")),
            }
        }
    };
    tokio::time::timeout(Duration::from_millis(budget("helloMs") as u64), read)
        .await
        .map_err(|_| NetworkError::new("NETWORK_HELLO_TIMEOUT"))?
}
/// A connection-scoped fence for original owner jobs that have crossed the
/// final handoff. They finish their ACK, then release remote watch resources
/// if this connection disappeared while registration was in flight.
struct ConnectionLifetime(Arc<AtomicBool>);
impl Drop for ConnectionLifetime {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}
fn identity_check_delay() -> Duration {
    // One task per active device context, 5.5–6h jitter. Idle connections do
    // not poll Space or renew certificates; offers still renew on demand.
    let random = uuid::Uuid::new_v4();
    let jitter = u16::from_le_bytes([random.as_bytes()[0], random.as_bytes()[1]]) as u64 % 1801;
    Duration::from_secs(5 * 3600 + 1800 + jitter)
}
enum Work {
    Returned {
        channel_id: String,
        op_id: String,
        return_route_id: String,
        event_id: String,
        settlement: myagents_agent_network_protocol::ReturnSettlement,
        allocation: Option<Allocation>,
    },
    Metadata {
        allocation: Option<Allocation>,
        reply: oneshot::Sender<Result<Value, NetworkError>>,
        result: Result<Value, NetworkError>,
    },
    Catalog(Result<u64, NetworkError>),
    Hydrate {
        catalog_seq: u64,
        result: Result<LocalPolicy, NetworkError>,
    },
    Precheck {
        op_id: String,
        result: Result<local_owner::PreparedTarget, Outcome>,
    },
    Executed {
        op_id: String,
        return_route_id: Option<String>,
        outcome: Outcome,
        allocation: Option<Allocation>,
    },
    Peer {
        offer: Offer,
        result: Result<NetworkIdentity, NetworkError>,
    },
    RenewIdentity(Result<NetworkIdentity, NetworkError>),
    Offer {
        channel_id: String,
        result: Result<VerifiedOffer, NetworkError>,
    },
    Resolve {
        op_id: String,
        result: Result<CallableAgent, NetworkError>,
    },
}
/// The relay confirms a catalog sequence. A settings change can invalidate
/// local policy while that acknowledgement is in flight.
#[derive(Default, PartialEq, Eq)]
enum CatalogReady {
    #[default]
    Unsent,
    Pending,
    Confirmed,
    Published,
}

impl CatalogReady {
    fn confirm(&mut self, accepted: u64, current: u64) -> Result<(), NetworkError> {
        if *self != Self::Pending || accepted != current {
            return Err(NetworkError::new("CONTROL_UNEXPECTED"));
        }
        *self = Self::Confirmed;
        Ok(())
    }

    fn take_ready(&mut self, policy_current: bool) -> bool {
        if *self != Self::Confirmed || !policy_current {
            return false;
        }
        *self = Self::Published;
        true
    }
}

async fn connect(
    app: &tauri::AppHandle,
    owner: &AgentNetwork,
    manager: &ManagedSidecarManager,
    commands: &mut mpsc::Receiver<Command>,
    account: NetworkAccountSession,
    generation: u64,
    previous: Option<PreviousConnection>,
    previous_out: &mut Option<(String, PreviousConnection)>,
    renewed: Option<NetworkIdentity>,
    reconnect: &mut super::reconnect::ReconnectBackoff,
    returns: &mut ReturnState,
) -> Result<NetworkIdentity, NetworkError> {
    // Auth/HTTP/Hello can be slow during an outage. Keep the original App
    // owner servicing terminal callbacks, admission settlements and deadlines.
    let prepared = async {
        let identity = match renewed {
            Some(identity) if identity.account.binding_id() == account.binding_id() => {
                account.ensure_current()?;
                identity
            }
            _ => NetworkIdentity::initialize(account, None).await.map_err(|e| e.at_stage("identity"))?,
        };
        let transport = Arc::new(NetworkTransport::new(
            &identity.network_url,
            identity.device_key(),
            owner.memory.clone(),
        ).map_err(|e| e.at_stage("transport"))?);
        let metadata = transport
            .json(NetworkRoute::Network, &identity.token, None)
            .await.map_err(|e| e.at_stage("metadata"))?;
        let recovery = metadata["capabilities"]
            .as_array()
            .is_some_and(|caps| caps.iter().any(|c| c == "return-resume-v1"));
        let mut capabilities: Vec<String> = ["tls13-mtls", "typed-rpc", "permit-v1", "return-v1"]
            .map(str::to_owned)
            .to_vec();
        if recovery {
            capabilities.push("return-resume-v1".into());
        }
        let mut socket = transport.websocket(&identity.token).await.map_err(|e| e.at_stage("upgrade"))?;
        send(
            &mut socket,
            ClientMessage::Hello {
                client_version: env!("CARGO_PKG_VERSION").into(),
                capabilities,
                previous_connection: previous,
            },
        )
        .await.map_err(|e| e.at_stage("hello"))?;
        let (scope, local, resume) = initial_hello(&mut socket, &identity.scope)
            .await.map_err(|e| e.at_stage("hello"))?;
        Ok::<_, NetworkError>((identity, transport, socket, scope, local, resume, recovery))
    };
    tokio::pin!(prepared);
    let mut maintenance = tokio::time::interval(Duration::from_secs(1));
    let (mut identity, transport, mut socket, scope, local, resume, recovery) = loop {
        tokio::select! {
            result = &mut prepared => break result?,
            Some(completed) = returns.work.next(), if !returns.work.is_empty() => settle_owner_work(completed, &mut returns.source, &mut returns.target),
            Some(command) = commands.recv() => returns.offline_command(command, generation),
            _ = maintenance.tick() => returns.maintain(app, manager),
        }
    };
    let ReturnState {
        source: source_returns,
        target: target_returns,
        work: owner_work,
        allocation: return_allocation,
    } = returns;
    if !recovery {
        source_returns.invalidate("RETURN_RESUME_UNSUPPORTED");
        target_returns.invalidate("RETURN_RESUME_UNSUPPORTED");
    }
    *previous_out = Some((identity.account.binding_id().to_owned(), resume));
    let connection_lifetime = ConnectionLifetime(Arc::new(AtomicBool::new(true)));
    let mut work: FuturesUnordered<BoxFuture<'static, Work>> = FuturesUnordered::new();
    let mut pairs = Pairs::new(owner.memory.clone());
    let mut calls = Calls::default();
    source_returns.verify_local(&local);
    target_returns.verify_local(&local);
    if return_allocation.is_none() {
        *return_allocation = Some(owner.memory.reserve(budget("dedupBytes"))?);
    }
    let mut incoming_calls = Incoming::new(owner.memory.clone());
    // Compact dedup/route/sequence registries and a bounded metadata snapshot.
    let _registry_allocation = owner.memory.reserve(budget("catalogBytes"))?;
    let mut prepared_targets = HashMap::<String, local_owner::PreparedTarget>::new();
    let mut catalog_seq = 1;
    let mut catalog_busy = true;
    let mut pending_offers = HashMap::<String, (Offer, NetworkIdentity)>::new();
    let mut hydrated = false;
    let mut local_policy = None::<LocalPolicy>;
    let mut hydrate_busy = false;
    let mut hydrate_dirty = false;
    let mut ready = CatalogReady::default();
    let mut last_server = Instant::now();
    let mut last_ping = Instant::now();
    let mut next_identity_check = None::<Instant>;
    let mut identity_check_busy = false;
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    work.push(catalog_work(
        manager.clone(),
        transport.clone(),
        identity.token.clone(),
        scope.clone(),
        catalog_seq,
    ));
    loop {
        identity.account.ensure_current()?;
        tokio::select! {
            incoming = socket.next() => {
                last_server = Instant::now();
                match incoming {
                    Some(Ok(Message::Ping(bytes))) => socket.send(Message::Pong(bytes)).await
                        .map_err(|_| NetworkError::new("NETWORK_CONNECTION_CLOSED"))?,
                    Some(Ok(Message::Pong(_))) => {},
                    Some(Ok(Message::Text(text))) => {
                        if text=="ma-network-pong" {continue;}
                        let envelope = ServerEnvelope::parse(text.as_bytes()).map_err(|_| NetworkError::new("CONTROL_INVALID"))?;
                        if envelope.message.scope().is_some_and(|current| current != &scope) { return Err(NetworkError::new("CONTROL_SCOPE_MISMATCH")); }
                        match envelope.message {
                            ServerMessage::Ready { catalog_seq: accepted, .. } => ready.confirm(accepted, catalog_seq)?,
                            ServerMessage::Changed { change, .. } => {
                                if matches!(change, myagents_agent_network_protocol::ChangeScope::Settings | myagents_agent_network_protocol::ChangeScope::Catalog) {
                                    local_policy = None; hydrate_dirty = true;
                                }
                                let snapshot = owner.snapshot(); owner.publish(app, generation, snapshot);
                            }
                            ServerMessage::AuthRefreshed { expires_at, .. } if expires_at == identity.access.exp => {},
                            ServerMessage::Error { code, retryable } => {let mut error=NetworkError::cloud(&code,400);error.retryable=retryable;
                                if let Some(op)=incoming_calls.control_op(&envelope.control_id) {
                                    prepared_targets.remove(&op);
                                    if let Some((channel,response,_allocation))=incoming_calls.finish(&op,error_outcome(error)) {let _=pairs.send(&channel,BusinessObject::Response(response));}
                                } else if !source_returns.control_failed(&envelope.control_id,&error.code)&&!target_returns.control_failed(&envelope.control_id,error.clone())&&!calls.control_failed(&envelope.control_id,error.clone()) {return Err(error);}
                            }
                            ServerMessage::ChannelOffer { channel_id, initiator, responder, initiator_connection_epoch,
                                responder_connection_epoch, initiator_binding, responder_binding, .. } => {
                                if work.len() >= budget("pending") { return Err(NetworkError::new("NETWORK_REQUEST_CAPACITY")); }
                                if let Err(error) = pairs.reserve(&channel_id) {
                                    send(&mut socket, ClientMessage::Close { scope: scope.clone(), channel_id, reason: error.code }).await?;
                                    continue;
                                }
                                let offer = Offer { channel_id: channel_id.clone(), initiator, responder, initiator_epoch: initiator_connection_epoch,
                                    responder_epoch: responder_connection_epoch, initiator_binding, responder_binding };
                                offer.validate_scope(&local,&scope.connection_epoch)?;
                                let identity=identity.clone();
                                work.push(async move {Work::Peer {offer,result:identity.ensure_peer().await}}.boxed());
                            }
                            ServerMessage::ChannelAccepted {channel_id,initiator_binding,responder_binding,..} => {
                                pairs.accepted(&channel_id)?;
                                let (mut offer,identity)=pending_offers.remove(&channel_id).ok_or_else(||NetworkError::new("CHANNEL_OFFER_MISSING"))?;
                                offer.initiator_binding=Some(initiator_binding);offer.responder_binding=Some(responder_binding);
                                let local=local.clone();let epoch=scope.connection_epoch.clone();
                                work.push(async move {Work::Offer {channel_id,result:offer.verify(&identity,&local,&epoch).await}}.boxed());
                            }
                            ServerMessage::Credit {channel_id,sequence,received_bytes,..} => pairs.credit(&channel_id,sequence,received_bytes)?,
                            ServerMessage::ChannelReady { channel_id, .. } => pairs.ready(&channel_id)?,
                            ServerMessage::ChannelClosed { channel_id, .. } => {
                                pairs.remove(&channel_id);pending_offers.remove(&channel_id);calls.channel_closed(&channel_id);target_returns.channel_closed(&channel_id);
                                for op in incoming_calls.channel_ops(&channel_id) {
                                    prepared_targets.remove(&op);
                                    incoming_calls.finish(&op,error_outcome(NetworkError::new("ADMISSION_UNCONFIRMED")));
                                }
                            }
                            ServerMessage::OpPrepared { op_id, target_mount_id, target, target_connection_epoch, .. } => {
                                match calls.prepared(&envelope.control_id, &op_id, &target_mount_id, &target, &target_connection_epoch, &local) {
                                    Ok((channel_id, object)) => {
                                        if let Err(error) = pairs.send(&channel_id, object) {
                                            calls.fail(&op_id, error);
                                            send(&mut socket, ClientMessage::Release { scope: scope.clone(), op_id }).await?;
                                        }
                                    }
                                    Err(error) if error.code == "OP_NOT_CURRENT" => {
                                        send(&mut socket, ClientMessage::Release { scope: scope.clone(), op_id }).await?;
                                    }
                                    Err(error) => return Err(error),
                                }
                            }
                            permit @ ServerMessage::Permit {..} => {
                                identity.account.ensure_current()?;
                                if owner.generation()!=generation {return Err(NetworkError::new("ACCOUNT_BINDING_CHANGED"));}
                                let invocation=match incoming_calls.permit(&envelope.control_id,&permit,&local,&scope) {
                                    Ok(invocation)=>invocation,
                                    Err(error) if error.code=="PERMIT_ALREADY_CONSUMED"||error.code=="OP_NOT_CURRENT"=>continue,
                                    Err(error) if error.code=="PERMIT_EXPIRED"=>{
                                        if let ServerMessage::Permit {op_id,return_route_id,..}=&permit {
                                            prepared_targets.remove(op_id);
                                            if let Some((channel,response,_allocation))=incoming_calls.finish(op_id,error_outcome(error)) {let _=pairs.send(&channel,BusinessObject::Response(response));}
                                            send(&mut socket,ClientMessage::CloseRoute {scope:scope.clone(),return_route_id:return_route_id.clone(),reason:"PERMIT_EXPIRED".into()}).await?;
                                        }
                                        continue;
                                    },
                                    Err(error)=>return Err(error),
                                };
                                let manager=manager.clone();let op_id=invocation.op_id.clone();let return_route_id=invocation.return_route_id.clone();
                                let session_search = incoming_calls.channel(&op_id).is_some_and(|channel| pairs.supports_session_search(channel));
                                let session_history_blocks = incoming_calls.channel(&op_id)
                                    .is_some_and(|channel| pairs.supports_session_history_blocks(channel));
                                let prepared=prepared_targets.remove(&op_id).ok_or_else(||NetworkError::new("TARGET_PREPARATION_MISSING"))?;
                                let retained=match target_returns.register(&invocation,&permit,prepared.identity.local_session_id.as_deref()) {
                                    Ok(retained)=>retained,
                                    Err(error)=>{
                                    if let Some((channel,response,_allocation))=incoming_calls.finish(&op_id,error_outcome(error)) {let _=pairs.send(&channel,BusinessObject::Response(response));}
                                    send(&mut socket,ClientMessage::CloseRoute {scope:scope.clone(),return_route_id:return_route_id.expect("permit route"),reason:"RETURN_CAPACITY".into()}).await?;
                                    continue;
                                }};
                                let watch_alive=target_returns.watch_lifetime(&op_id);
                                let connection_id=owner.connection_id.clone();let memory=owner.memory.clone();let app=app.clone();let account=identity.account.clone();let connection_alive=connection_lifetime.0.clone();let deadline=incoming_calls.admitted_until(&op_id).ok_or_else(||NetworkError::new("PERMIT_INVALID"))?;
                                let execution=async move {
                                    let mut allocation = None;
                                    let outcome=if let Some(fresh)=prepared.fresh {
                                        let reference=if matches!(&invocation.operation,myagents_agent_network_protocol::Operation::Start(p) if p.reply_back) {
                                            Some(crate::inbox::types::NetworkReturnReference {connection_id:Some(connection_id.clone()),op_id:uuid::Uuid::parse_str(&op_id).expect("validated op"),
                                                return_route_id:uuid::Uuid::parse_str(return_route_id.as_deref().expect("validated permit")).expect("validated route")})
                                        } else {None};
                                        let guard_app=app.clone();
                                        local_owner::start_outcome(fresh.admit(&app,reference,move || {
                                            account.ensure_current().map_err(|error|error.code)?;
                                            if !connection_alive.load(Ordering::Acquire)||guard_app.state::<ManagedAgentNetwork>().current_generation(&connection_id)!=Some(generation) {return Err("ACCOUNT_BINDING_CHANGED".into());}
                                            if Instant::now()>=deadline {return Err("PERMIT_EXPIRED".into());}Ok(())
                                        }).await)
                                    } else if let Some(send)=prepared.send {
                                        let myagents_agent_network_protocol::Operation::Send(params)=&invocation.operation else {unreachable!("prepared send operation")};
                                        let reference=if params.reply_back {Some(crate::inbox::types::NetworkReturnReference {connection_id:Some(connection_id.clone()),op_id:uuid::Uuid::parse_str(&op_id).expect("validated op"),return_route_id:uuid::Uuid::parse_str(return_route_id.as_deref().expect("validated route")).expect("validated route")})}else{None};
                                        let guard_app=app.clone();
                                        local_owner::send_outcome(params,send.admit_network(&app,reference,move || {
                                            account.ensure_current().map_err(|error|error.code)?;
                                            if !connection_alive.load(Ordering::Acquire)||guard_app.state::<ManagedAgentNetwork>().current_generation(&connection_id)!=Some(generation) {return Err("ACCOUNT_BINDING_CHANGED".into());}
                                            if Instant::now()>=deadline {return Err("PERMIT_EXPIRED".into());}Ok(())
                                        }).await)
                                    } else if matches!(&invocation.operation,myagents_agent_network_protocol::Operation::Watch(_)) {
                                        let guard_app=app.clone();
                                        let (outcome,reserved)=local_owner::watch(&app,&manager,&invocation,memory,connection_id.clone(),watch_alive.clone().expect("registered watch lifetime"),move || {
                                            account.ensure_current().map_err(|error|error.code)?;
                                            if !connection_alive.load(Ordering::Acquire)||guard_app.state::<ManagedAgentNetwork>().current_generation(&connection_id)!=Some(generation) {return Err("ACCOUNT_BINDING_CHANGED".into());}
                                            if watch_alive.as_ref().is_some_and(|alive| !alive.load(Ordering::Acquire)) {return Err("WATCH_CANCELLED".into());}
                                            if Instant::now()>=deadline {return Err("PERMIT_EXPIRED".into());}Ok(())
                                        }).await;
                                        allocation=reserved;outcome
                                    } else { match local_owner::read(&manager,&invocation,session_history_blocks,session_search,memory).await {
                                        Ok((outcome, reserved)) => { allocation=Some(reserved); outcome }, Err(error) => error_outcome(error)
                                    }};
                                    let expects_return=match &outcome {
                                        Outcome::Start {result}=>result["replyBack"]==true&&result["accepted"]!=false,
                                        Outcome::Send {result}=>result["replyBack"]==true&&(result["delivered"]==true||result["unconfirmed"]==true),
                                        Outcome::Watch {result}=>result["watched"]==true&&result["delivery"]=="registered"&&result["coalesced"]!=true,_=>false,
                                    };
                                    Work::Executed {op_id,return_route_id:if expects_return {None} else {return_route_id},outcome,allocation}
                                }.boxed();
                                if retained {owner_work.push(execution);} else {work.push(execution);}
                            }
                            ref route @ ServerMessage::RouteOpened {ref source,..} if source==&local => {
                                match calls.route_opened(route,&local,&scope) {
                                    Ok(())=>source_returns.route(route)?,
                                    Err(error) if error.code=="OP_NOT_CURRENT"=>{},
                                    Err(error)=>return Err(error),
                                }
                            }
                            ServerMessage::RouteSuspended {return_route_id,remaining_ms,..} => {source_returns.suspended(&return_route_id,remaining_ms);target_returns.suspended(&return_route_id,remaining_ms);},
                            ServerMessage::RouteResumed {return_route_id,source_connection_epoch,target_connection_epoch,..} => {source_returns.resumed(&return_route_id,&source_connection_epoch,&target_connection_epoch);target_returns.resumed(&return_route_id,&source_connection_epoch,&target_connection_epoch);},
                            ServerMessage::RouteClosed {return_route_id,reason,..}=> {source_returns.close_route(&return_route_id,&reason);target_returns.close_route(&return_route_id,&reason);},
                            ServerMessage::RouteRebound {return_route_id,channel_id,..}=> {
                                match target_returns.rebound(&envelope.control_id,&return_route_id,&channel_id) {
                                    Ok(object)=> {if let Err(error)=pairs.send(&channel_id,object) {target_returns.close_route(&return_route_id,&error.code);send(&mut socket,ClientMessage::CloseRoute {scope:scope.clone(),return_route_id,reason:error.code}).await?;}},
                                    Err(error) if error.code=="RETURN_NOT_PENDING"=>{},
                                    Err(error)=>return Err(error),
                                }
                            },
                            ServerMessage::RouteOpened {..} => {},
                            ServerMessage::Hello {..} | ServerMessage::AuthRefreshed {..} => return Err(NetworkError::new("CONTROL_UNEXPECTED")),
                        }
                    }
                    Some(Ok(Message::Binary(bytes))) => {
                        let (channel_id, payload) = myagents_agent_network_protocol::decode_tls_frame(&bytes)
                            .map_err(|_| NetworkError::new("TLS_FRAME_INVALID"))?;
                        match pairs.feed(&channel_id, payload) {
                            Ok((objects,_decoded_allocation)) => {
                                let (sequence,received_bytes)=pairs.release_credit(&channel_id,bytes.len())?;
                                send(&mut socket,ClientMessage::Credit {scope:scope.clone(),channel_id:channel_id.clone(),sequence,received_bytes}).await?;
                                for object in objects {
                                    // A response/ACK write can retire this pair while
                                    // dispatching the current decoded batch. Remaining
                                    // objects cannot use a retired pair's identity.
                                    if !pairs.has_channel(&channel_id) { break; }
                                    match object {
                                        BusinessObject::Response(response) => {
                                            source_returns.response(&response.op_id,&response.outcome)?;
                                            if let Some(op_id) = calls.response(&channel_id, response)? {
                                                send(&mut socket, ClientMessage::Release { scope: scope.clone(), op_id }).await?;
                                            }
                                        }
                                        BusinessObject::Invoke(invocation) => {
                                            let (peer,epoch)=pairs.peer(&channel_id)?;
                                            let op_id=invocation.op_id.clone();
                                            let request_id=invocation.request_id.clone();
                                            match incoming_calls.insert(invocation,&channel_id,peer,epoch,&local,pairs.buffered_bytes()+calls.bytes()+source_returns.bytes()+target_returns.bytes()) {
                                                Ok(Admission::New) => {
                                                    let preparation=incoming_calls.preparation(&op_id)?;
                                                    let manager=manager.clone();let app=app.clone();
                                                    let session_search=pairs.supports_session_search(&channel_id);
                                                    work.push(async move {Work::Precheck {op_id,result:local_owner::prepare(&app,&manager,&preparation,session_search).await}}.boxed());
                                                }
                                                Ok(Admission::Pending) => {},
                                                Ok(Admission::Completed(response)) => {let _=pairs.send(&channel_id,BusinessObject::Response(response));},
                                                Err(error) => {
                                                    // Reject this invocation without disconnecting other
                                                    // Agents or discarding already accepted return routes.
                                                    let response=myagents_agent_network_protocol::RpcResponse {version:1,op_id,request_id,sender_sequence:1,outcome:error_outcome(error)};
                                                    let _=pairs.send(&channel_id,BusinessObject::Response(response));
                                                },
                                            }
                                        }
                                        BusinessObject::Event(event)=> {
                                            let (peer,epoch)=pairs.peer(&channel_id)?;
                                            match source_returns.event(&event,peer,epoch,&local,&scope.connection_epoch)? {
                                                ReturnAdmission::Deliver(intent)=> {
                                                    let event_id=event.event["eventId"].as_str().expect("validated event").to_owned();
                                                    let allocation = match owner.memory.reserve(measure(&event)?.0 * 3) {
                                                        Ok(allocation) => allocation,
                                                        Err(_) => {
                                                            let settlement=myagents_agent_network_protocol::ReturnSettlement::Dropped;
                                                            source_returns.finish(&event.op_id,&event_id,settlement.clone())?;
                                                            let _=pairs.send(&channel_id,BusinessObject::Ack(myagents_agent_network_protocol::ReturnAck {version:1,sender_sequence:1,op_id:event.op_id,return_route_id:event.return_route_id,event_id,settlement}));
                                                            continue;
                                                        }
                                                    };
                                                    let app=app.clone();let manager=manager.clone();let channel_id=channel_id.clone();
                                                    owner_work.push(async move {let settlement=local_owner::deliver_return(&app,&manager,intent,event.event).await;
                                                        Work::Returned {channel_id,op_id:event.op_id,return_route_id:event.return_route_id,event_id,settlement,allocation:Some(allocation)}}.boxed());
                                                },
                                                ReturnAdmission::Joined(settlement)=> {
                                                    let event_id=event.event["eventId"].as_str().expect("validated event").to_owned();
                                                    let channel_id=channel_id.clone();
                                                    owner_work.push(async move { Work::Returned { channel_id, op_id:event.op_id,
                                                        return_route_id:event.return_route_id,event_id,settlement:settlement.await,allocation:None } }.boxed());
                                                },
                                                ReturnAdmission::Pending=>{},
                                                ReturnAdmission::Cached(settlement)=>{let _=pairs.send(&channel_id,BusinessObject::Ack(myagents_agent_network_protocol::ReturnAck {
                                                    version:1,op_id:event.op_id,sender_sequence:1,return_route_id:event.return_route_id,
                                                    event_id:event.event["eventId"].as_str().expect("validated event").into(),settlement}));},
                                            }
                                        },
                                        BusinessObject::Ack(ack)=> {
                                            let (peer,epoch)=pairs.peer(&channel_id)?;
                                            match target_returns.ack(ack,&channel_id,peer,epoch) {
                                                Ok(return_route_id)=> {send(&mut socket,ClientMessage::CloseRoute {scope:scope.clone(),return_route_id,reason:"RETURN_COMPLETED".into()}).await?;},
                                                Err(error) if error.code=="RETURN_CONTEXT_LOST"||error.code=="RETURN_NOT_PENDING"=>{},
                                                Err(error)=>return Err(error),
                                            }
                                        },
                                        _ => return Err(NetworkError::new("BUSINESS_CONTEXT_NOT_FOUND")),
                                    }
                                }
                            }
                            Err(error) => {
                                pairs.remove(&channel_id);
                                send(&mut socket, ClientMessage::Close { scope: scope.clone(), channel_id, reason: error.code }).await?;
                            }
                        }
                    },
                    Some(Ok(Message::Frame(_))) | Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return Err(NetworkError::new("NETWORK_CONNECTION_CLOSED")),
                }
            }
            Some(completed) = async { tokio::select! {
                completed = work.next(), if !work.is_empty() => completed,
                completed = owner_work.next(), if !owner_work.is_empty() => completed,
            } }, if !work.is_empty() || !owner_work.is_empty() => {
                match completed {
                    Work::Returned {channel_id,op_id,return_route_id,event_id,settlement,allocation:_allocation}=> {
                        if source_returns.finish(&op_id,&event_id,settlement.clone()).is_ok() {
                            // Commit the local receipt before ACK. A lost channel
                            // cannot inject a second Inbox event on rebind.
                            let _=pairs.send(&channel_id,BusinessObject::Ack(myagents_agent_network_protocol::ReturnAck {
                                version:1,op_id,sender_sequence:1,return_route_id,event_id,settlement}));
                        }
                    },
                    Work::Metadata { allocation: _allocation, reply, result } => { identity.account.ensure_current()?; let _ = reply.send(result); }
                    Work::Resolve { op_id, result } => {
                        if let Err(error) = result.and_then(|target| { source_returns.resolved(&op_id,&target); calls.resolved(&op_id, target, &local) }) { calls.fail(&op_id, error); }
                    }
                    Work::Catalog(result) => {
                        catalog_busy = false; let accepted = result.map_err(|e| e.at_stage("catalog"))?;
                        if accepted != catalog_seq { return Err(NetworkError::new("CATALOG_NOT_CURRENT").at_stage("catalog")); }
                        local_policy = None; hydrate_dirty = true;
                    }
                    Work::Hydrate { catalog_seq: hydrated_seq, result } => {
                        hydrate_busy = false;
                        // A later catalog/settings notification invalidates this
                        // projection even if its HTTP response arrives last.
                        if hydrated_seq == catalog_seq && !hydrate_dirty {
                            local_policy = Some(result.map_err(|e| e.at_stage("policy"))?);
                            if hydrated {
                                let mut snapshot = owner.snapshot();
                                let name = local_policy.as_ref().map(|policy| policy.device_name.clone());
                                if snapshot.device_name != name {
                                    snapshot.device_name = name;
                                    owner.publish(app, generation, snapshot);
                                }
                            }
                            if !catalog_busy && ready == CatalogReady::Unsent {
                                send(&mut socket, ClientMessage::Ready { scope: scope.clone(), catalog_seq }).await?;
                                ready = CatalogReady::Pending;
                            }
                        }
                    }
                    Work::Offer { channel_id, result } => {
                        let installed = result.and_then(|verified| pairs.install(verified, &local, &scope.connection_epoch));
                        match installed {
                            Ok(_) => {}
                            Err(error) => { pairs.remove(&channel_id); send(&mut socket, ClientMessage::Close { scope: scope.clone(), channel_id, reason: error.code }).await?; }
                        }
                    }
                    Work::RenewIdentity(result)=> {
                        identity_check_busy=false;
                        match result {
                            Ok(updated)=>identity=updated,
                            Err(error) if error.retryable && identity.peer.as_ref().is_some_and(|peer| peer.binding.expires_at > jsonwebtoken::get_current_timestamp()) => {
                                // The original leaf and connection remain valid. The
                                // same active-context task will check again; idle
                                // connections still have no renewal polling.
                                ulog_warn!("[agent-network] peer renewal deferred: {}", error.code);
                            },
                            Err(error)=>return Err(error),
                        }
                    },
                    Work::Peer {offer,result} => {
                        let channel_id=offer.channel_id.clone();
                        match result {
                            Ok(updated) => {
                                let signed_binding=updated.peer.as_ref().ok_or_else(||NetworkError::new("NETWORK_CERTIFICATE_INVALID"))?.signed_binding.clone();
                                identity=updated.clone();
                                pending_offers.insert(channel_id.clone(),(offer,updated));
                                send(&mut socket,ClientMessage::Accept {scope:scope.clone(),channel_id,signed_binding}).await?;
                            }
                            Err(error) => {pairs.remove(&channel_id);send(&mut socket,ClientMessage::Close {scope:scope.clone(),channel_id,reason:error.code}).await?;}
                        }
                    }
                    Work::Precheck {op_id,result} => {
                        match result {
                            Ok(prepared) => {if let Err(error)=incoming_calls.prepared(&op_id) {
                                if error.code!="OP_NOT_CURRENT" {return Err(error);}
                            } else {prepared_targets.insert(op_id,prepared);}},
                            Err(outcome) => {if let Some((channel,response,_allocation))=incoming_calls.finish(&op_id,outcome) {let _=pairs.send(&channel,BusinessObject::Response(response));}}
                        }
                    }
                    Work::Executed {op_id,return_route_id,outcome,allocation:_response_allocation} => {
                        if return_route_id.is_some() {target_returns.cancel(&op_id);}
                        if let Some((channel,response,_allocation))=incoming_calls.finish(&op_id,outcome) {let _=pairs.send(&channel,BusinessObject::Response(response));}
                        if let Some(return_route_id)=return_route_id {send(&mut socket,ClientMessage::CloseRoute {scope:scope.clone(),return_route_id,reason:"READ_COMPLETED".into()}).await?;}
                    }
                }
            }
            Some(command) = commands.recv() => {
                if let Command::Watches(command)=command {
                    if command.generation!=generation { let _=command.reply.send(Err(NetworkError::new("ACCOUNT_BINDING_CHANGED"))); continue; }
                    let (result,routes)=source_returns.watches(&command.source_session,command.cancel.as_deref(),command.all);
                    for return_route_id in routes {send(&mut socket,ClientMessage::CloseRoute {scope:scope.clone(),return_route_id,reason:"WATCH_CANCELLED".into()}).await?;}
                    let _=command.reply.send(Ok(result)); continue;
                }
                if let Command::Return {generation:command_generation,callback}=command {
                    if command_generation!=generation {let _=callback.reply.send(Err(NetworkError::new("ACCOUNT_BINDING_CHANGED")));continue;}
                    if let Err((callback,error))=target_returns.enqueue(callback,pairs.buffered_bytes()+calls.bytes()+incoming_calls.bytes()+source_returns.bytes()) {let _=callback.reply.send(Err(error));}
                    continue;
                }
                if let Command::Rpc(mut command) = command {
                    if command.generation != generation || !hydrated || work.len() >= budget("pending") {
                        if let Some(reply) = command.reply.take() { let _ = reply.send(Err(NetworkError::new("CONNECTOR_NOT_READY"))); }
                        continue;
                    }
                    let return_intent=ReturnIntent::from_request(&command.request,&command.caller,command.return_scope)?;
                    let reference = command.request.reference().map_err(|_| NetworkError::new("INVALID_REFERENCE"))?.agent;
                    let op_id = match calls.insert(command.request, command.caller, &mut command.reply, command.queued_at, &local, Some(command.allocation), pairs.buffered_bytes()+incoming_calls.bytes()+target_returns.bytes()+source_returns.bytes()) {
                        Ok(op) => op,
                        Err(error) => { if let Some(reply) = command.reply.take() { let _ = reply.send(Err(error)); } continue; }
                    };
                    if let Some(intent)=return_intent {
                        if let Err(error)=source_returns.reserve(&op_id,intent) {calls.fail(&op_id,error);continue;}
                    }
                    let transport = transport.clone(); let token = identity.token.clone(); let account = identity.account.clone();
                    work.push(async move { let result = async {
                        account.ensure_current()?;
                        let value = transport.json(NetworkRoute::Resolve { network_id: &reference.network_id, mount_id: &reference.mount_id }, &token, None).await?;
                        account.ensure_current()?;
                        serde_json::from_value(value).map_err(|_| NetworkError::new("NETWORK_METADATA_INVALID"))
                    }.await; Work::Resolve { op_id, result } }.boxed());
                    continue;
                }
                let Command::Metadata(command) = command else { unreachable!("RPC handled above") };
                if command.generation != generation || !hydrated {
                    let _ = command.reply.send(Err(NetworkError::new("ACCOUNT_BINDING_CHANGED"))); continue;
                }
                if work.len() >= budget("pending") {
                    let _ = command.reply.send(Err(NetworkError::new("NETWORK_REQUEST_CAPACITY"))); continue;
                }
                let transport = transport.clone(); let token = identity.token.clone(); let account = identity.account.clone();
                work.push(async move {
                    let result = async { account.ensure_current()?;
                        let body = command.request.body()?;
                        let owned = transport.json_owned(command.request.route(), &token, body).await?;
                        account.ensure_current()?; Ok(owned) }.await;
                    let (result, allocation) = match result { Ok((value, allocation)) => (Ok(value), Some(allocation)), Err(error) => (Err(error), None) };
                    Work::Metadata { allocation, reply: command.reply, result }
                }.boxed());
            }
            _ = owner.catalog_changed.notified(), if !catalog_busy && ready != CatalogReady::Pending => {
                catalog_seq = catalog_seq.checked_add(1).filter(|value| *value <= 9_007_199_254_740_991)
                    .ok_or_else(|| NetworkError::new("CATALOG_SEQUENCE_EXHAUSTED"))?;
                catalog_busy = true; ready = CatalogReady::Unsent;
                local_policy = None;
                work.push(catalog_work(manager.clone(), transport.clone(), identity.token.clone(), scope.clone(), catalog_seq));
            }
            _ = tick.tick() => {
                source_returns.expire();
                let active=!source_returns.is_empty()||!target_returns.is_empty();
                if !active {next_identity_check=None;}
                else if !identity_check_busy {
                    let due=next_identity_check.get_or_insert_with(||Instant::now()+identity_check_delay());
                    if *due<=Instant::now() {
                        *due=Instant::now()+identity_check_delay();
                        if identity.renewal_due() {
                            identity_check_busy=true;let identity=identity.clone();
                            work.push(async move {Work::RenewIdentity(identity.ensure_peer().await)}.boxed());
                        }
                    }
                }
                target_returns.expire();
                for op in incoming_calls.expired(Instant::now()) {
                    prepared_targets.remove(&op);
                    if let Some((channel,response,_allocation))=incoming_calls.finish(&op,error_outcome(NetworkError::new("ADMISSION_UNCONFIRMED"))) {let _=pairs.send(&channel,BusinessObject::Response(response));}
                }
                for op_id in calls.expire(Instant::now()) {
                    // Releasing a route is resource cleanup, never remote cancel.
                    send(&mut socket, ClientMessage::Release { scope: scope.clone(), op_id }).await?;
                }
                if last_server.elapsed() > Duration::from_millis(budget("offlineMs") as u64) {
                    return Err(NetworkError::new("NETWORK_CONNECTION_TIMEOUT"));
                }
                for (channel_id, reason) in pairs.expired() {
                    pairs.remove(&channel_id);calls.channel_closed(&channel_id);target_returns.channel_closed(&channel_id);
                    send(&mut socket, ClientMessage::Close { scope: scope.clone(), channel_id, reason: reason.into() }).await?;
                }
                if identity.access.exp<=jsonwebtoken::get_current_timestamp() {return Err(NetworkError::new("NETWORK_TOKEN_EXPIRED"));}
                if last_ping.elapsed()>=Duration::from_millis(budget("pingMs") as u64) {
                    socket.send(Message::Text("ma-network-ping".into())).await.map_err(|_|NetworkError::new("NETWORK_CONNECTION_CLOSED"))?;
                    last_ping=Instant::now();
                }

            }
        }
        if ready.take_ready(local_policy.is_some()) {
            hydrated = true;
            reconnect.recovered();
            owner.publish(app, generation, NetworkSnapshot {
                connection_id: owner.connection_id.clone(),
                state: "ready",
                principal_id: Some(local.principal_id.clone()),
                network_id: Some(local.network_id.clone()),
                device_name: local_policy.as_ref().map(|policy| policy.device_name.clone()),
                error: None,
                revision: 0,
                auth_generation: 0,
            });
        }
        source_returns.prune_unsent(&calls);
        deliver_unavailable(app, manager, source_returns);
        if hydrated {
            for action in source_returns.advance(&scope) {
                send_control(&mut socket, action.id, action.message).await?;
            }
        }
        for action in if hydrated {
            target_returns.advance(&pairs, &scope)
        } else {
            Vec::new()
        } {
            send_control(&mut socket, action.id, action.message).await?;
        }
        for action in calls.advance(&pairs, &local, &scope) {
            send_control(&mut socket, action.id, action.message).await?;
        }
        if let Some(policy) = &local_policy {
            for (op, action) in incoming_calls.advance(policy, &scope) {
                match action {
                    Ok(action) => {
                        send_control(&mut socket, action.id, action.message).await?;
                    }
                    Err(error) => {
                        if let Some((channel, response, _allocation)) =
                            incoming_calls.finish(&op, error_outcome(error))
                        {
                            let _ = pairs.send(&channel, BusinessObject::Response(response));
                        }
                    }
                }
            }
        }

        if hydrate_dirty && !hydrate_busy && !catalog_busy {
            hydrate_dirty = false;
            hydrate_busy = true;
            let transport = transport.clone();
            let token = identity.token.clone();
            let local = local.clone();
            work.push(
                async move {
                    Work::Hydrate {
                        catalog_seq,
                        result: hydrate(&transport, &token, &local).await,
                    }
                }
                .boxed(),
            );
        }
        while let Some(frame) = pairs.next_frame()? {
            tokio::time::timeout(
                Duration::from_millis(budget("backpressureMs") as u64),
                socket.send(Message::Binary(frame)),
            )
            .await
            .map_err(|_| NetworkError::new("NETWORK_BACKPRESSURE"))?
            .map_err(|_| NetworkError::new("NETWORK_CONNECTION_CLOSED"))?;
        }
        // A bounded pair writer failure retires that pair, never the healthy
        // outer connection or another peer's accepted return/watch contexts.
        for (channel_id, error) in pairs.take_failures() {
            pairs.remove(&channel_id);
            pending_offers.remove(&channel_id);
            calls.channel_closed(&channel_id);
            target_returns.channel_closed(&channel_id);
            for op in incoming_calls.channel_ops(&channel_id) {
                prepared_targets.remove(&op);
                incoming_calls.finish(
                    &op,
                    error_outcome(NetworkError::new("ADMISSION_UNCONFIRMED")),
                );
            }
            send(
                &mut socket,
                ClientMessage::Close {
                    scope: scope.clone(),
                    channel_id,
                    reason: error.code,
                },
            )
            .await?;
        }
        for channel_id in pairs.announce_ready() {
            send(
                &mut socket,
                ClientMessage::ChannelReady {
                    scope: scope.clone(),
                    channel_id,
                },
            )
            .await?;
        }
    }
}
fn catalog_work(
    manager: ManagedSidecarManager,
    transport: Arc<NetworkTransport>,
    token: zeroize::Zeroizing<String>,
    scope: ConnectionScope,
    catalog_seq: u64,
) -> BoxFuture<'static, Work> {
    async move {
        let result = async {
            let items = read_local_catalog(&manager).await?;
            let snapshot = CatalogSnapshot {
                version: 1,
                connection_epoch: scope.connection_epoch,
                catalog_seq,
                items,
            };
            let value =
                serde_json::to_value(snapshot).map_err(|_| NetworkError::new("CATALOG_INVALID"))?;
            myagents_agent_network_protocol::validate_catalog(&value)
                .map_err(|_| NetworkError::new("CATALOG_INVALID"))?;
            let uploaded = transport
                .json(NetworkRoute::Catalog, &token, Some(value))
                .await?;
            uploaded["catalogSeq"]
                .as_u64()
                .ok_or_else(|| NetworkError::new("CATALOG_INVALID"))
        }
        .await;
        Work::Catalog(result)
    }
    .boxed()
}

fn metadata_response_lost(mutation: bool, auth_changed: bool) -> NetworkError {
    NetworkError::new(if auth_changed {
        "ACCOUNT_BINDING_CHANGED"
    } else if mutation {
        "NETWORK_REQUEST_UNCONFIRMED"
    } else {
        "NETWORK_TRANSPORT_FAILED"
    })
}

#[cfg(test)]
mod handshake_tests {
    use super::*;
    use serde_json::json;
    use tokio_tungstenite::{tungstenite::protocol::Role, WebSocketStream};

    #[test]
    fn ready_during_policy_refresh_waits_for_current_policy_without_sending_again() {
        let mut ready = CatalogReady::Pending;
        assert!(ready.confirm(1, 2).is_err());
        assert!(!ready.take_ready(true));
        ready.confirm(2, 2).unwrap();
        assert!(!ready.take_ready(false));
        assert!(ready.take_ready(true));
        assert!(!ready.take_ready(true));
        assert!(ready.confirm(2, 2).is_err());
    }

    #[tokio::test]
    async fn change_before_hello_does_not_drop_the_socket_or_authorize_another_epoch() {
        let id = || uuid::Uuid::new_v4().to_string();
        let expected = crate::agent_network::crypto::KeyScope {
            issuer: "https://fixture.invalid".into(),
            environment: "production".into(),
            principal_id: "fixture".into(),
            service_id: id(),
            device_id: id(),
            key_generation: 1,
        };
        let network = id();
        let epoch = id();
        let boot = id();
        for same in [true, false] {
            let (client, server) = tokio::io::duplex(8192);
            let mut client = WebSocketStream::from_raw_socket(client, Role::Client, None).await;
            let mut server = WebSocketStream::from_raw_socket(server, Role::Server, None).await;
            for frame in [
                json!({"version":1,"type":"change.available","controlId":id(),"scope":"presence","revision":2,
                    "serviceId":expected.service_id,"networkId":network,"bootEpoch":boot,
                    "connectionEpoch":if same {epoch.clone()} else {id()}}),
                json!({"version":1,"type":"hello.result","controlId":id(),"connectorNonce":id(),
                    "serviceId":expected.service_id,"networkId":network,"bootEpoch":boot,"connectionEpoch":epoch,
                    "networkRevision":2,"membershipRevision":1,"identity":{
                        "serviceId":expected.service_id,"environment":expected.environment,"networkId":network,
                        "principalId":expected.principal_id,"deviceId":expected.device_id,"keyGeneration":1}}),
            ] {
                server.send(Message::Text(frame.to_string())).await.unwrap();
            }
            let result = initial_hello(&mut client, &expected).await;
            if same {
                assert_eq!(result.unwrap().0.connection_epoch, epoch);
            } else {
                assert_eq!(result.err().unwrap().code, "CONTROL_SCOPE_MISMATCH");
            }
        }
    }
}

#[cfg(test)]
mod metadata_response_tests {
    use super::metadata_response_lost;

    #[test]
    fn lost_read_response_is_not_an_uncertain_save() {
        assert_eq!(
            metadata_response_lost(false, false).code,
            "NETWORK_TRANSPORT_FAILED"
        );
    }

    #[test]
    fn same_account_disconnect_preserves_uncertain_write() {
        assert_eq!(
            metadata_response_lost(true, false).code,
            "NETWORK_REQUEST_UNCONFIRMED"
        );
    }

    #[test]
    fn real_auth_boundary_fences_both_operation_kinds() {
        for mutation in [false, true] {
            assert_eq!(
                metadata_response_lost(mutation, true).code,
                "ACCOUNT_BINDING_CHANGED"
            );
        }
    }
}
