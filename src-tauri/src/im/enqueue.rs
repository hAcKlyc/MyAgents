use super::*;

// ===== IM Pipeline v2 — Pattern C helpers =====

/// Lazily ensure an `ImEventConsumer` task is running for `session_key`.
/// Detects Sidecar rotation (port change) and respawns when needed.
/// Returns the consumer handle so the caller can register a new ReplySlot.
///
/// `sidecar_manager` is consulted in a final-check inside the registry lock:
/// the (session_id, generation) captured by the caller must still be live
/// when we're about to insert. Otherwise (sidecar removed during the gap
/// between caller's `ensure_sidecar` and our lock acquisition) we abort the
/// insert and return a fresh-but-unregistered router — this avoids
/// installing an orphan consumer that hammers a dead port until the next
/// idle collector tick. The caller's next message will retry through a
/// fresh `ensure_sidecar` and re-enter this function with a new generation.
#[allow(clippy::too_many_arguments)]
// Single call site; refactoring into a
// struct would not improve readability and would obscure the lifetime
// relationships between borrowed parameters.
/// Returns `Some(router)` when a consumer is bound and ready (either
/// reused or freshly spawned). Returns `None` when the captured sidecar
/// identity `(session_id, generation)` is no longer live in the manager —
/// either the sidecar was removed during the gap between caller's
/// `ensure_sidecar` and our lock, or it was upgraded to a different
/// session_id key. Callers MUST treat `None` as "abort this message;
/// retry on next" rather than blindly proceeding to register/enqueue:
/// without a consumer in the registry, SSE events from the (possibly
/// recreated) sidecar have no listener and any registered ReplySlot
/// would leak.
pub(super) async fn ensure_im_consumer<A>(
    consumers: &ImConsumers,
    sidecar_manager: &ManagedSidecarManager,
    session_key: &str,
    sidecar_port: u16,
    sidecar_session_id: &str,
    sidecar_generation: u64,
    retired_peer: Option<RetiredPeer>,
    initial_replay_request_id: String,
    adapter: Arc<A>,
    pending_approvals: PendingApprovals,
    pending_questions: PendingQuestions,
    stream_client: Client,
    on_terminal: Arc<dyn Fn(String, reply_router::TerminalOutcome) + Send + Sync>,
) -> Option<reply_router::SharedReplyRouter>
where
    A: adapter::ImStreamAdapter + Send + Sync + 'static,
{
    let mut guard = consumers.lock().await;
    guard.retain(|_, handle| !handle.cancel.load(std::sync::atomic::Ordering::SeqCst));
    if let Some(existing) = guard.get(session_key) {
        // Reuse the existing entry only if EVERYTHING about the sidecar
        // identity matches: same session_id (catches `upgrade_session_id` —
        // SidecarManager rewrites its key while keeping the underlying
        // process; consumer would otherwise stay bound to the old logical id
        // and miss future stop broadcasts), same port, same generation (the
        // global instance ID), not already cancelled, AND the captured
        // identity is currently live in the manager. The last check closes
        // the upgrade-during-gap race: if `on_terminal` upgraded the
        // session_id between caller's capture and our lock, broadcast for
        // (old_sid, gen) is in flight — manager already shows old_sid as
        // not live, so we cancel + respawn against the latest captured info
        // instead of returning the stale entry.
        let identity_match = existing.sidecar_session_id == sidecar_session_id
            && existing.sidecar_port == sidecar_port
            && existing.sidecar_generation == sidecar_generation
            && !existing.cancel.load(std::sync::atomic::Ordering::SeqCst);
        let identity_live = identity_match
            && sidecar_manager
                .lock()
                .unwrap()
                .is_live(sidecar_session_id, sidecar_generation);
        if identity_live {
            return Some(Arc::clone(&existing.reply_router));
        }
        // Any drift OR captured identity no longer live — cancel old before
        // respawn. Falling through still hits the post-cancel final-check
        // below, which will return None if no live sidecar matches the
        // captured identity at all.
        existing
            .cancel
            .store(true, std::sync::atomic::Ordering::SeqCst);
        guard.remove(session_key);
    }

    // Final-check: is the *specific* sidecar instance still live? Use
    // `is_live` (not just `generation_for`) — `is_live` requires both the
    // sidecars HashMap entry to exist AND the generation to match the one
    // we captured. This catches the gap between caller's ensure_sidecar and
    // our lock: if a stop landed during that gap, the subscriber may not
    // have drained it yet and `sidecar_generations` may even still hold a
    // stale entry, but `sidecars.contains_key` would be false.
    {
        let mgr = sidecar_manager.lock().unwrap();
        if !mgr.is_live(sidecar_session_id, sidecar_generation) {
            ulog_warn!(
                "[im] ensure_im_consumer aborting insert for {} — sidecar instance {}@gen{} no longer live. Caller should abort and retry on next message.",
                session_key, sidecar_session_id, sidecar_generation
            );
            return None;
        }
    }

    let cancel: event_consumer::CancelFlag = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let retire_when_idle: event_consumer::CancelFlag =
        Arc::new(std::sync::atomic::AtomicBool::new(false));
    let release_owner_on_retire = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let reply_router = reply_router::shared_router(pending_approvals, pending_questions);
    reply_router.lock().await.set_lifecycle(
        Arc::clone(&cancel),
        sidecar_manager.clone(),
        sidecar_session_id.to_string(),
        sidecar_generation,
    );
    let join = event_consumer::spawn_consumer(
        stream_client,
        sidecar_port,
        sidecar_session_id.to_string(),
        initial_replay_request_id,
        Arc::clone(&reply_router),
        adapter,
        event_consumer::ConsumerLifetime {
            cancel: Arc::clone(&cancel),
            retire_when_idle: Arc::clone(&retire_when_idle),
            manager: sidecar_manager.clone(),
            generation: sidecar_generation,
            retired_peer,
            release_owner_on_retire: Arc::clone(&release_owner_on_retire),
        },
        on_terminal,
    );
    guard.insert(
        session_key.to_string(),
        ImConsumerHandle {
            retire_when_idle,
            release_owner_on_retire,
            cancel,
            reply_router: Arc::clone(&reply_router),
            sidecar_port,
            sidecar_session_id: sidecar_session_id.to_string(),
            sidecar_generation,
            _join: join,
        },
    );
    Some(reply_router)
}

/// Preserve already-admitted ReplySlots while the peer moves to another Session.
/// Retired consumers stay in the same lifecycle registry so Channel stop still owns them.
pub(super) async fn retire_im_consumer(
    consumers: &ImConsumers,
    _manager: &ManagedSidecarManager,
    session_key: &str,
) {
    let mut guard = consumers.lock().await;
    if let Some(handle) = guard.remove(session_key) {
        handle
            .retire_when_idle
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let key = format!(
            "retired:{session_key}:{}:{}",
            handle.sidecar_session_id, handle.sidecar_generation
        );
        guard.insert(key, handle);
    }
}

/// The exiting consumer releases the exact old route only after its ReplySlots
/// have settled. The peer fence prevents releasing a route reattached meanwhile.
pub(super) struct RetiredPeer {
    pub router: Arc<Mutex<SessionRouter>>,
    pub lock: Arc<Mutex<()>>,
    pub key: String,
}

impl RetiredPeer {
    pub async fn release(self, manager: &ManagedSidecarManager, session_id: &str) {
        let _peer = self.lock.lock().await;
        let owner = {
            let router = self.router.lock().await;
            if router.get_peer_session(&self.key).is_some_and(|peer| peer.session_id == session_id) {
                return;
            }
            router.sidecar_owner(&self.key)
        };
        if let Err(error) = crate::sidecar::release_session_sidecar(manager, session_id, &owner).await {
            ulog_warn!("[im] Retired peer release failed: {}", error);
        }
    }
}

pub(super) async fn retire_primary_consumer(
    consumers: &ImConsumers, manager: &ManagedSidecarManager, channel_id: &str,
    session_key: &str, old_session: &str,
) {
    let mut guard = consumers.lock().await;
    let matches = guard.get(session_key).is_some_and(|handle| handle.sidecar_session_id == old_session);
    if matches {
        if let Some(handle) = guard.remove(session_key) {
            handle.release_owner_on_retire.store(true, std::sync::atomic::Ordering::SeqCst);
            handle.retire_when_idle.store(true, std::sync::atomic::Ordering::SeqCst);
            let key = format!("retired:{session_key}:{}:{}", handle.sidecar_session_id, handle.sidecar_generation);
            let replies = Arc::clone(&handle.reply_router);
            let cancel = Arc::clone(&handle.cancel);
            guard.insert(key, handle);
            drop(guard);
            if replies.lock().await.slot_count() == 0 {
                cancel.store(true, std::sync::atomic::Ordering::SeqCst);
            }
        }
        return;
    }
    drop(guard);
    let owner = super::channel_sidecar_owner(Some(channel_id), session_key);
    if let Err(error) = crate::sidecar::release_session_sidecar(manager, old_session, &owner).await {
        ulog_warn!("[im] Old primary binding release failed: {}", error);
    }
}

/// Cancel + remove a consumer. Wired into shutdown / idle-collect / runtime-drift
/// (C3 fix): Tokio JoinHandles don't auto-cancel on drop, so the long-poll loop
/// would keep reconnecting against a dead Sidecar port if the AtomicBool isn't
/// flipped explicitly.
pub(super) async fn drop_im_consumer(consumers: &ImConsumers, session_key: &str) {
    let mut guard = consumers.lock().await;
    if let Some(handle) = guard.remove(session_key) {
        handle
            .cancel
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }
}

/// Idle policy never owns execution. Serialize with admission/handover, then
/// transfer other surfaces' accepted work before releasing the binding lease.
/// The callback reuses SidecarManager's existing background completion owner.
pub(super) async fn collect_idle_im_sessions(
    router: &Arc<Mutex<SessionRouter>>,
    manager: &ManagedSidecarManager,
    consumers: &ImConsumers,
    peer_locks: &PeerLocks,
    preserve_execution: impl Fn(&str) -> Result<(), String>,
) -> usize {
    let candidates = router.lock().await.idle_candidates();
    let mut collected = 0;
    for (key, session_id, port) in candidates {
        let peer_lock = {
            let mut locks = peer_locks.lock().await;
            locks
                .entry(key.clone())
                .or_insert_with(|| Arc::new(Mutex::new(())))
                .clone()
        };
        let _peer_guard = peer_lock.lock().await;
        if !router
            .lock()
            .await
            .idle_binding_matches(&key, &session_id, port)
        {
            continue;
        }
        let replies = consumers
            .lock()
            .await
            .get(&key)
            .map(|h| h.reply_router.clone());
        if let Some(replies) = replies {
            if replies.lock().await.slot_count() > 0 {
                continue;
            }
        }
        if let Err(error) = preserve_execution(&session_id) {
            ulog_warn!("[im] Idle handoff failed: {}", error);
            continue;
        }
        let owner = router.lock().await.sidecar_owner(&key);
        if let Err(error) =
            crate::sidecar::release_session_sidecar(manager, &session_id, &owner).await
        {
            ulog_warn!("[im] Idle release failed: {}", error);
            continue;
        }
        router
            .lock()
            .await
            .commit_idle_release(&key, &session_id, port);
        drop_im_consumer(consumers, &key).await;
        collected += 1;
    }
    collected
}

/// POST /api/im/enqueue — synchronous enqueue, returns immediately.
/// Replaces `stream_to_im` for the new IM Pipeline v2 protocol. peer_lock
/// (held by the caller) wraps only this call (~ms), enabling concurrent
/// in-flight messages on the same chat_id.
pub(super) async fn enqueue_to_sidecar(
    client: &Client,
    port: u16,
    msg: &ImMessage,
    session_key: &str,
    images: Option<&Vec<serde_json::Value>>,
    bot_id: Option<&str>,
    bot_name: Option<&str>,
    group_context: Option<&GroupStreamContext>,
    metadata_birth_pending: bool,
    allowed_users: Option<&[String]>,
    adapter_bridge_context: Option<(u16, String, Vec<String>)>,
) -> Result<Option<String>, RouteError> {
    let source_owned;
    let source: &str = match (&msg.platform, &msg.source_type) {
        (ImPlatform::Telegram, ImSourceType::Private) => "telegram_private",
        (ImPlatform::Telegram, ImSourceType::Group) => "telegram_group",
        (ImPlatform::Feishu, ImSourceType::Private) => "feishu_private",
        (ImPlatform::Feishu, ImSourceType::Group) => "feishu_group",
        (ImPlatform::Dingtalk, ImSourceType::Private) => "dingtalk_private",
        (ImPlatform::Dingtalk, ImSourceType::Group) => "dingtalk_group",
        (ImPlatform::OpenClaw(ref id), ImSourceType::Private) => {
            source_owned = format!("{}_private", id);
            &source_owned
        }
        (ImPlatform::OpenClaw(ref id), ImSourceType::Group) => {
            source_owned = format!("{}_group", id);
            &source_owned
        }
    };
    let mut source_metadata = msg.source_metadata.clone();
    if !msg.attachments.is_empty()
        && source_metadata
            .context_data
            .as_ref()
            .and_then(|data| data["attachments"].as_array())
            .is_none_or(Vec::is_empty)
    {
        let context = source_metadata.context_data.get_or_insert_with(|| json!({
            "reply":null,"history":[],"mentions":null,"attachments":[],"parts":[],"platformContext":[]
        }));
        context["attachments"] = json!(msg
            .attachments
            .iter()
            .map(|item| json!({
                "kind":if item.mime_type.starts_with("image/") {"image"} else {"file"},
                "name":item.file_name,"localPath":null,"caption":null
            }))
            .collect::<Vec<_>>());
    }
    let mut body = json!({
        "message": msg.text,
        "source": source,
        "sourceId": msg.chat_id,
        "originSessionKey": session_key,
        "senderName": msg.sender_name,
        "requestId": msg.request_id,
        "senderId": msg.sender_id,
        "accountId": msg.account_id,
        "receivedAt": msg.timestamp.to_rfc3339(),
        "sourceMetadata": source_metadata,
        "isMention": msg.is_mention,
        "metadataBirthPending": metadata_birth_pending,
        "hostInteraction": HostInteractionCapability::for_platform(&msg.platform),
    });
    if let Some(imgs) = images {
        if !imgs.is_empty() {
            body["images"] = json!(imgs);
        }
    }
    if let Some(bid) = bot_id {
        body["botId"] = json!(bid);
    }
    if let Some(bn) = bot_name {
        body["botName"] = json!(bn);
    }
    if let Some(gc) = group_context {
        body["sourceType"] = json!("group");
        // Plugin routing may fall back to chat ID; only its explicit hint is a name.
        body["groupName"] = match msg.platform {
            ImPlatform::OpenClaw(_) => json!(msg.hint_group_name),
            _ => json!(gc.group_name),
        };
        body["groupPlatform"] = json!(match &gc.platform {
            ImPlatform::Telegram => "Telegram".to_string(),
            ImPlatform::Feishu => "飞书".to_string(),
            ImPlatform::Dingtalk => "钉钉".to_string(),
            ImPlatform::OpenClaw(id) => id.clone(),
        });
        body["groupActivation"] = json!(match gc.activation {
            GroupActivation::Mention => "mention",
            GroupActivation::Always => "always",
        });
        body["isFirstGroupTurn"] = json!(gc.is_first_turn);
        body["isMention"] = json!(gc.is_mention);
        body["messageCount"] = json!(gc.message_count);
        if let Some(ref history) = gc.pending_history {
            body["pendingHistory"] = json!(history);
        }
        // Empty is an authoritative value: group channels allow all runtime
        // tools by default. Always put the array on the wire so the Sidecar
        // cannot reinterpret omission as a legacy deny list.
        body["groupToolsDeny"] = json!(gc.tools_deny);
    }
    if let Some(ref rtb) = msg.reply_to_body {
        if !rtb.is_empty() {
            body["replyToBody"] = json!(rtb);
        }
    }
    if let Some(ref gsp) = msg.group_system_prompt {
        if !gsp.is_empty() {
            body["groupSystemPrompt"] = json!(gsp);
        }
    }
    if let Some((bridge_port, bridge_plugin_id, tool_groups)) = adapter_bridge_context {
        body["bridgePort"] = json!(bridge_port);
        body["bridgePluginId"] = json!(bridge_plugin_id);
        body["bridgeEnabledToolGroups"] = json!(tool_groups);
        body["senderId"] = json!(msg.sender_id);
        if let Some(account_id) = msg.account_id.as_deref() {
            body["accountId"] = json!(account_id);
        }
        let is_owner = match allowed_users {
            Some(users) if !users.is_empty() => users.contains(&msg.sender_id),
            _ => false,
        };
        body["senderIsOwner"] = json!(msg
            .access_admission
            .as_ref()
            .map_or(is_owner, |admission| admission.sender_is_owner));
    }

    let url = format!("http://127.0.0.1:{}/api/im/enqueue", port);
    let response = client
        .post(&url)
        .header("X-MyAgents-Request-Id", &msg.request_id)
        .json(&body)
        .send()
        .await
        .map_err(|e| RouteError::Unavailable(e.to_string()))?;

    if !response.status().is_success() {
        let status = response.status().as_u16();
        let error_text = response.text().await.unwrap_or_default();
        return Err(RouteError::Response(status, error_text));
    }

    // Parse response: { success, requestId, accepted, sessionId }
    let resp_body: serde_json::Value = response
        .json()
        .await
        .map_err(|e| RouteError::Unavailable(format!("enqueue parse: {}", e)))?;
    Ok(resp_body["sessionId"].as_str().map(String::from))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::post, Json, Router};
    use std::sync::{Arc, Mutex};

    fn ask_cap(platform: ImPlatform) -> String {
        HostInteractionCapability::for_platform(&platform).ask_user_question
    }

    #[test]
    fn host_interaction_supports_cards_and_text_answers() {
        assert_eq!(ask_cap(ImPlatform::Feishu), "native-card");
        assert_eq!(ask_cap(ImPlatform::OpenClaw("feishu".to_string())), "text");
        assert_eq!(ask_cap(ImPlatform::OpenClaw("lark".to_string())), "text");
        assert_eq!(ask_cap(ImPlatform::OpenClaw("qqbot".to_string())), "text");
        assert_eq!(ask_cap(ImPlatform::Telegram), "native-card");
        assert_eq!(ask_cap(ImPlatform::Dingtalk), "text");
    }

    fn test_group_message() -> ImMessage {
        ImMessage {
            access_admission: None,
            source_metadata: Default::default(),
            chat_id: "group-1".to_string(),
            message_id: "message-1".to_string(),
            text: "hello".to_string(),
            sender_id: "user-1".to_string(),
            sender_name: Some("User".to_string()),
            account_id: None,
            source_type: ImSourceType::Group,
            platform: ImPlatform::Telegram,
            timestamp: chrono::Utc::now(),
            attachments: vec![],
            media_group_id: None,
            is_mention: true,
            reply_to_bot: false,
            hint_group_name: Some("Group".to_string()),
            reply_to_body: None,
            group_system_prompt: None,
            request_id: "request-1".to_string(),
            delivery_protocol: None,
        }
    }

    fn test_group_context(tools_deny: Vec<String>) -> GroupStreamContext {
        GroupStreamContext {
            group_name: "Group".to_string(),
            platform: ImPlatform::Telegram,
            activation: GroupActivation::Mention,
            is_first_turn: true,
            pending_history: None,
            tools_deny,
            is_mention: true,
            message_count: 1,
        }
    }

    #[tokio::test]
    async fn group_enqueue_sends_authoritative_empty_and_non_empty_tool_deny_lists() {
        let captured = Arc::new(Mutex::new(Vec::<serde_json::Value>::new()));
        let app = Router::new().route(
            "/api/im/enqueue",
            post({
                let captured = Arc::clone(&captured);
                move |Json(payload): Json<serde_json::Value>| {
                    let captured = Arc::clone(&captured);
                    async move {
                        captured.lock().expect("capture mutex").push(payload);
                        Json(serde_json::json!({ "success": true, "sessionId": "session-1" }))
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind enqueue test server");
        let port = listener.local_addr().expect("enqueue server addr").port();
        let server = tauri::async_runtime::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = crate::local_http::json_client(std::time::Duration::from_secs(5));
        let message = test_group_message();
        for context in [
            test_group_context(vec![]),
            test_group_context(vec!["CustomDangerousTool".to_string()]),
        ] {
            enqueue_to_sidecar(
                &client,
                port,
                &message,
                "fixture:group",
                None,
                None,
                None,
                Some(&context),
                false,
                None,
                None,
            )
            .await
            .expect("group enqueue succeeds");
        }

        let payloads = captured.lock().expect("capture mutex");
        assert_eq!(payloads.len(), 2);
        assert_eq!(payloads[0]["groupToolsDeny"], serde_json::json!([]));
        assert_eq!(
            payloads[1]["groupToolsDeny"],
            serde_json::json!(["CustomDangerousTool"])
        );

        server.abort();
    }
}
