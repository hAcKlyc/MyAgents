use super::*;
use crate::im::channel_messaging::{
    media_types, resolve_scope, target_types, transport_target, ChannelCapability, ChannelTarget,
    ResolvedChannelScope, ScopeRequest,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ChannelContextRequest {
    sidecar_id: String,
    team_primary_source: Option<String>,
    origin_channel_id: Option<String>,
    origin_session_key: Option<String>,
}

pub(super) fn caller(
    headers: &HeaderMap,
    sidecar: &str,
) -> Result<crate::sidecar::SessionProcessSource, String> {
    let generation = request_sidecar_generation(headers)
        .map_err(|_| "A valid Sidecar generation is required.")?;
    get_sidecar_state()
        .ok_or("Session owner unavailable.")?
        .lock()
        .map_err(|_| "Session owner unavailable.")?
        .resolve_session_process_source(sidecar, generation)
        .ok_or_else(|| "A live Session process is required.".into())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct PrimaryWake {
    sidecar_id: String,
    agent_id: String,
    session_id: String,
    generation: u64,
}

pub(super) async fn authorize_primary_wake(headers: HeaderMap, Json(wake): Json<PrimaryWake>) -> Json<Value> {
    let Ok(evidence) = super::binding_evidence::observe(Some(&wake.agent_id), None, true) else {
        return Json(json!({"ok": false, "accepted": false}));
    };
    let dispatch = get_sidecar_state().and_then(|sidecars| {
        sidecars.lock().ok()?.acquire_session_dispatch(&wake.session_id).ok().flatten()
    });
    let accepted = dispatch.as_ref().is_some_and(|dispatch| dispatch.generation() == wake.generation)
        && request_sidecar_generation(&headers).ok() == Some(wake.generation)
        && caller(&headers, &wake.sidecar_id).is_ok_and(|source| source.product_session_id == wake.session_id)
        && im::primary_session::allows_primary_heartbeat(&wake.agent_id, &wake.session_id);
    Json(json!({"ok": true, "accepted": accepted, "bindingEvidence": evidence}))
}

pub(super) async fn channel_context_handler(
    headers: HeaderMap,
    Json(request): Json<ChannelContextRequest>,
) -> Json<Value> {
    let result = async {
        let source = caller(&headers, &request.sidecar_id)?;
        let origin = match (
            request.origin_channel_id.as_deref(),
            request.origin_session_key.as_deref(),
        ) {
            (None, None) => None,
            (Some(channel), Some(key)) if valid_identity(channel) && valid_identity(key) => {
                Some((channel, key))
            }
            _ => return Err("Origin requires both channelId and sessionKey.".into()),
        };
        let scope = resolve_scope(
            get_agents(),
            get_im_bots(),
            &source.product_session_id,
            &source.workspace_path,
            ScopeRequest::TurnContext(origin),
        )
        .await?;
        let mut projection = scope.projection();
        if let Some(sender) = request.team_primary_source {
            let channel = scope.binding.as_ref().ok_or("Target no longer bound")?;
            let agent = scope.channels.iter().find(|c| c.id == channel.channel_id)
                .and_then(|c| c.agent_id.as_deref()).ok_or("Target Agent unavailable")?;
            let key = scope.session_key.as_deref().ok_or("Target chat unavailable")?;
            let keys = im::router::peer_binding_keys(Some(agent), key);
            let keys: Vec<_> = keys.iter().map(String::as_str).collect();
            let evidence = super::binding_evidence::observe(Some(agent), Some(&super::binding_evidence::PeerEvidence {
                state: im::health::agent_channel_health_path(agent, &channel.channel_id),
                channel_id: &channel.channel_id, keys: &keys,
            }), false)?;
            let owner = im::channel_handoff::channel_owner(get_agents(), get_im_bots(), &channel.channel_id).await?;
            if owner.current_notification_peer(key).await?.is_none_or(|peer| peer.session_id != source.product_session_id) {
                return Err("Target chat changed before handoff".to_owned());
            }
            if !im::primary_session::primary_agent_for_project(
                &im::config_store::project_id_for_agent(agent).ok_or("Team unavailable")?
            ).is_some_and(|owner| owner.team_primary && owner.primary_session_id.as_ref() == Some(&sender)) {
                return Err("Source Team main chat changed".to_owned());
            }
            projection["bindingEvidence"] = evidence;
        }
        if scope.primary_bindings.is_some() {
            if let Some(agent_id) = scope.primary_agent_id.as_deref() {
                projection["primaryAgentId"] = json!(agent_id);
            }
            if scope.team_primary {
                return Ok(projection);
            }
            let project_id = crate::session_metadata::local_session_project_binding(&source.product_session_id).flatten();
            if let Some(manager) = get_sidecar_state().and_then(|shared| shared.lock().ok()) {
                projection["liveSiblingSessionIds"] = json!(manager
                    .live_workspace_sessions(&source.workspace_path, project_id.as_deref())
                    .into_iter()
                    .filter(|id| id != &source.product_session_id)
                    .collect::<Vec<_>>());
            }
        }
        Ok::<_, String>(projection)
    }
    .await;
    Json(result.unwrap_or_else(|error| serde_json::json!({"ok":false,"error":error})))
}

use serde_json::{json, Value};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TargetInput {
    #[serde(rename = "type", default)]
    kind: String,
    #[serde(default)]
    id: String,
    id_type: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AttachmentInput {
    path: String,
    caption: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MessageInput {
    context: Option<String>,
    text: Option<String>,
    attachments: Option<Vec<AttachmentInput>>,
    target: Option<TargetInput>,
    channel_id: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SendRequest {
    sidecar_id: String,
    request: MessageInput,
    task_turn: Option<TaskTurn>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TaskTurn {
    task_id: String,
    queue_id: String,
}

fn valid_identity(value: &str) -> bool {
    !value.trim().is_empty() && value.len() <= 1024
}

fn resolve_target(
    input: Option<TargetInput>,
    binding: Option<ChannelTarget>,
    channel_id: Option<String>,
    platform: &im::types::ImPlatform,
    selected_id: &str,
) -> Result<ChannelTarget, String> {
    if binding.as_ref().is_some_and(|bound| {
        channel_id
            .as_deref()
            .is_some_and(|id| id != bound.channel_id)
    }) {
        return Err("channelId conflicts with this Session's binding.".into());
    }
    let Some(input) = input else {
        return binding.ok_or_else(|| "No default binding. Provide channelId and target.".into());
    };
    if !valid_identity(&input.id) {
        return Err("Target ID must contain 1–1024 UTF-8 bytes.".into());
    }
    let types = target_types(platform);
    let supported = types
        .as_array()
        .and_then(|types| types.iter().find(|entry| entry["type"] == input.kind))
        .ok_or_else(|| {
            target_format_error("Unsupported or missing target.type for this channel.")
        })?;
    let ids = supported["idTypes"]
        .as_array()
        .ok_or("Channel does not declare target ID types.")?;
    let id_type = input
        .id_type
        .or_else(|| (ids.len() == 1).then(|| ids[0].as_str().unwrap_or_default().to_string()))
        .ok_or_else(|| target_format_error("Specify target.idType from channel capabilities."))?;
    if !ids.iter().any(|value| value.as_str() == Some(&id_type)) {
        return Err(target_format_error(
            "Unsupported target.idType for this channel.",
        ));
    }
    Ok(ChannelTarget {
        channel_id: selected_id.into(),
        target_type: input.kind,
        id: input.id,
        id_type,
    })
}

fn handoff_input_error(input: &MessageInput, missing_id: bool, missing_channel: bool) -> Value {
    let mut fields = Vec::new();
    if missing_id {
        fields.push("target.id");
    }
    if input.text.as_ref().is_none_or(|s| s.trim().is_empty()) {
        fields.push("text");
    }
    if input.context.as_ref().is_none_or(|s| s.trim().is_empty()) {
        fields.push("context");
    }
    if missing_channel {
        fields.push("channelId");
    }
    handoff_missing_fields(fields)
}
fn handoff_missing_error(id: bool, text: bool, context: bool) -> Value {
    let fields: Vec<_> = [(id, "target.id"), (text, "text"), (context, "context")]
        .into_iter()
        .filter_map(|(missing, name)| missing.then_some(name))
        .collect();
    handoff_missing_fields(fields)
}
fn handoff_missing_fields(fields: Vec<&str>) -> Value {
    json!({"status":"failed","connection":null,"target":null,"items":[],"code":"CHANNEL_HANDOFF_INPUT_INCOMPLETE","missingFields":fields,
        "error":format!("无法提交跨会话消息：缺少 {}。\n发送给其他私聊、群聊或频道时，需要 target.id、text、context：\n目标 Session 会先接收发送内容和事情背景，再替你告知该会话用户并承接后续对话。\n请补齐目标 ID、待告知内容和事情上下文；本次未投递、未发送。\n完整用法与示例：myagents im send-message --help（向其他会话发送）。", fields.join("、"))})
}

fn validate_direct_content(
    text: Option<&str>,
    attachments: &[AttachmentInput],
) -> Result<(), String> {
    if text.is_none_or(|text| text.trim().is_empty()) && attachments.is_empty() {
        return Err("Provide non-empty text or an attachment for the current conversation. See myagents im send-message --help.".into());
    }
    Ok(())
}
fn target_format_error(detail: &str) -> String {
    format!("{detail} 发送到其他会话需要 target.id、text、context，目标 Session 接收背景后转达并承接后续对话；本次未投递、未发送。完整用法：myagents im send-message --help（向其他会话发送）。")
}

#[derive(Clone)]
struct PreparedAttachment {
    data: Arc<Vec<u8>>,
    name: String,
    image: bool,
    caption: Option<String>,
}

async fn prepare_attachments(
    inputs: Vec<AttachmentInput>,
    workspace: &std::path::Path,
) -> Result<Vec<PreparedAttachment>, String> {
    if inputs.len() > 32 {
        return Err("At most 32 attachments are allowed.".into());
    }
    let mut roots = vec![workspace.to_path_buf(), std::env::temp_dir()];
    if let Some(home) = dirs::home_dir() {
        roots.push(home.join(".myagents/tmp"));
    }
    let roots: Vec<_> = roots
        .into_iter()
        .filter_map(|root| std::fs::canonicalize(root).ok())
        .collect();
    let mut output = Vec::new();
    for input in inputs {
        let path = std::path::Path::new(&input.path);
        if !path.is_absolute() {
            return Err("Attachment paths must be absolute.".into());
        }
        let path = tokio::fs::canonicalize(path)
            .await
            .map_err(|error| error.to_string())?;
        if !roots.iter().any(|root| path.starts_with(root)) {
            return Err("Attachment is outside the current workspace and temporary roots.".into());
        }
        let media = MediaType::from_extension(
            path.extension()
                .and_then(|value| value.to_str())
                .unwrap_or_default(),
        );
        if media == MediaType::NonMedia {
            return Err("Unsupported attachment file type.".into());
        }
        let image = media == MediaType::Image;
        let limit = if image {
            10 * 1024 * 1024
        } else {
            50 * 1024 * 1024
        };
        let metadata = tokio::fs::metadata(&path)
            .await
            .map_err(|error| error.to_string())?;
        if !metadata.is_file() || metadata.len() > limit {
            return Err(format!(
                "Attachment must be a regular file no larger than {} MiB.",
                limit / 1024 / 1024
            ));
        }
        let data = tokio::fs::read(&path)
            .await
            .map_err(|error| error.to_string())?;
        if data.len() as u64 > limit {
            return Err("Attachment grew beyond the size limit.".into());
        }
        output.push(PreparedAttachment {
            data: Arc::new(data),
            name: path
                .file_name()
                .and_then(|value| value.to_str())
                .unwrap_or("file")
                .into(),
            image,
            caption: input.caption,
        });
    }
    Ok(output)
}

fn validate_media_capability(
    platform: &im::types::ImPlatform,
    attachments: &[PreparedAttachment],
) -> Result<(), String> {
    for attachment in attachments {
        let kind = if attachment.image { "image" } else { "file" };
        if !media_types(platform).contains(&kind) {
            return Err(format!(
                "This channel does not support sending {kind} attachments. No content was sent."
            ));
        }
    }
    Ok(())
}

use crate::im::channel_send::{failure_status, send_text, SendProgress};

pub(super) async fn send_channel_message_handler(
    headers: HeaderMap,
    Json(request): Json<SendRequest>,
) -> Json<Value> {
    // Only host-issued receipts can settle an identical scheduled report.
    // CLI payloads cannot claim either the turn identity or a send result.
    let result = execute(&headers, request).await.unwrap_or_else(
        |error| json!({"status":"failed","connection":null,"target":null,"items":[],"error":error}),
    );
    Json(json!({"ok":true,"result":result}))
}

async fn execute(headers: &HeaderMap, request: SendRequest) -> Result<Value, String> {
    let source = caller(headers, &request.sidecar_id)?;
    let turn = request
        .task_turn
        .as_ref()
        .map(|task| (task, source.product_session_id.as_str()));
    let input = request.request;
    let scope = resolve_scope(
        get_agents(),
        get_im_bots(),
        &source.product_session_id,
        &source.workspace_path,
        ScopeRequest::Strict,
    )
    .await?;
    if scope.primary_bindings.is_some() && !scope.team_primary {
        return send_primary_message(&scope, input, &source.workspace_path, turn).await;
    }
    let explicit = input.target.is_some();
    let intent = explicit || input.context.is_some();
    let missing_id = input.target.as_ref().is_none_or(|t| t.id.trim().is_empty());
    let missing_channel = scope.binding.is_none()
        && input
            .channel_id
            .as_ref()
            .is_none_or(|id| id.trim().is_empty());
    if (intent && missing_id) || missing_channel {
        return Ok(handoff_input_error(&input, missing_id, missing_channel));
    }
    let text = input.text.clone().filter(|text| !text.trim().is_empty());
    if !intent && text.is_none() && input.attachments.as_ref().is_none_or(Vec::is_empty) {
        return Err("Provide text or an attachment.".into());
    }
    let id = scope
        .binding
        .as_ref()
        .map(|target| target.channel_id.clone())
        .or(input.channel_id.clone())
        .ok_or("No default binding. Provide channelId and target.")?;
    let channel = scope
        .channels
        .iter()
        .find(|channel| channel.id == id)
        .ok_or("Channel does not belong to this Session's Agent.")?;
    let context = input.context.clone();
    let bound = scope.binding.clone();
    let target = resolve_target(
        input.target,
        scope.binding,
        input.channel_id,
        &channel.platform,
        &id,
    )?;
    let owner = im::channel_handoff::channel_owner(get_agents(), get_im_bots(), &id).await?;
    let resolved = if explicit {
        Some(owner.resolve(channel, &target).await?)
    } else {
        None
    };
    let cross = bound
        .as_ref()
        .is_none_or(|bound| resolved.as_ref().map(|r| &r.target).unwrap_or(&target) != bound);
    if cross && (text.is_none() || context.as_ref().is_none_or(|s| s.trim().is_empty())) {
        return Ok(handoff_missing_error(
            false,
            text.is_none(),
            context.as_ref().is_none_or(|s| s.trim().is_empty()),
        ));
    }
    if !cross {
        validate_direct_content(
            text.as_deref(),
            input.attachments.as_deref().unwrap_or_default(),
        )?;
    }
    // Read and validate every item before the first side effect.
    let attachments = prepare_attachments(
        input.attachments.unwrap_or_default(),
        &source.workspace_path,
    )
    .await?;
    validate_media_capability(&channel.platform, &attachments)?;
    if cross {
        let source_world = owner
            .source_world(channel, &source.product_session_id)
            .await?;
        if bound.is_some() && source_world.is_none() {
            return Err("Source binding changed before handoff".into());
        }
        let app = crate::logger::get_app_handle().ok_or("App owner unavailable")?;
        let manager = get_sidecar_state().ok_or("Session owner unavailable")?;
        let attachments = attachments
            .into_iter()
            .map(|a| im::channel_handoff::HandoffAttachment {
                mime_type: im::ext_to_mime(&a.name).to_string(),
                bytes: Arc::unwrap_or_clone(a.data),
                name: a.name,
                image: a.image,
                caption: a.caption,
            })
            .collect();
        return owner
            .deliver(
                app,
                manager,
                channel,
                im::channel_handoff::HandoffRequest {
                    conversation: resolved.ok_or("Explicit target required")?,
                    source_session: source.product_session_id.clone(),
                    from_team_primary: scope.team_primary,
                    source_world,
                    text: text.ok_or("text required")?,
                    context: context.ok_or("context required")?,
                    attachments,
                },
            )
            .await;
    }
    Ok(send_direct(
        &owner.adapter,
        channel,
        &target,
        text.as_deref(),
        attachments,
        turn,
    )
    .await)
}

async fn send_primary_message(
    scope: &ResolvedChannelScope,
    input: MessageInput,
    workspace: &std::path::Path,
    turn: Option<(&TaskTurn, &str)>,
) -> Result<Value, String> {
    let text = input.text.as_deref().filter(|text| !text.trim().is_empty());
    validate_direct_content(text, input.attachments.as_deref().unwrap_or_default())?;
    let broadcast = input.target.is_none() && input.channel_id.is_none();
    let targets = if broadcast {
        scope.primary_live_targets.clone()
    } else {
        let channel_id = input
            .channel_id
            .as_deref()
            .or_else(|| {
                scope
                    .binding
                    .as_ref()
                    .map(|target| target.channel_id.as_str())
            })
            .ok_or("Provide a channelId for this target.")?;
        let channel = scope
            .channels
            .iter()
            .find(|channel| channel.id == channel_id)
            .ok_or("Channel does not belong to this Session's Agent.")?;
        let target = if input.target.is_some() {
            resolve_target(input.target, None, None, &channel.platform, channel_id)?
        } else {
            let mut matches = scope
                .primary_live_targets
                .iter()
                .filter(|target| target.channel_id == channel_id);
            let target = matches
                .next()
                .ok_or("Channel has no online primary binding. Provide a target.")?;
            if matches.next().is_some() {
                return Err("Channel has multiple bound conversations. Provide a target.".into());
            }
            target.clone()
        };
        vec![target]
    };
    if targets.is_empty() {
        return Err("This primary Session has no online bound conversations.".into());
    }
    let attachments = prepare_attachments(input.attachments.unwrap_or_default(), workspace).await?;
    let results = futures::future::join_all(targets.iter().map(|target| async {
        let channel = scope
            .channels
            .iter()
            .find(|channel| channel.id == target.channel_id)
            .ok_or("Channel does not belong to this Session's Agent.")?;
        validate_media_capability(&channel.platform, &attachments)?;
        let adapter = scope
            .live_adapters
            .get(&target.channel_id)
            .ok_or("Channel is offline.")?;
        Ok::<_, String>(send_direct(adapter, channel, target, text, attachments.clone(), turn).await)
    }))
    .await;
    let mut receipts: Vec<_> = targets
        .into_iter()
        .zip(results)
        .map(|(target, result)| {
            result.unwrap_or_else(|error| {
                json!({
                    "status": "failed", "connection": {"channelId": target.channel_id},
                    "target": target, "items": [], "error": error,
                })
            })
        })
        .collect();
    if !broadcast {
        return Ok(receipts.pop().expect("one explicit destination"));
    }
    Ok(primary_broadcast_receipt(receipts))
}

fn primary_broadcast_receipt(receipts: Vec<Value>) -> Value {
    let (delivered, failed): (Vec<_>, Vec<_>) = receipts
        .into_iter()
        .partition(|receipt| receipt["status"] == "sent");
    let status = if failed.is_empty() {
        "sent"
    } else if !delivered.is_empty() || failed.iter().any(|receipt| receipt["status"] == "partial") {
        "partial"
    } else if failed.iter().any(|receipt| receipt["status"] == "unknown") {
        "unknown"
    } else {
        "failed"
    };
    json!({"status":status,"connection":null,"target":null,"items":[],"delivered":delivered,"failed":failed})
}

async fn send_direct(
    adapter: &im::AnyAdapter,
    channel: &ChannelCapability,
    target: &ChannelTarget,
    text: Option<&str>,
    attachments: Vec<PreparedAttachment>,
    turn: Option<(&TaskTurn, &str)>,
) -> Value {
    let transport = transport_target(&channel.platform, target);
    let total = usize::from(text.is_some()) + attachments.len();
    let mut items = Vec::new();
    let mut stopped = false;
    let mut accepted = 0;
    if let Some(text) = text {
        // Reserve each actual destination before the first platform request.
        // A CLI timeout or a slow sibling of a broadcast can otherwise let Task
        // settlement send the very same report again.
        use crate::task::notification::{receipt_key, DeliveryState, ExplicitTextReceipt};
        let pending = if let Some((task, session)) = turn {
            let receipt = ExplicitTextReceipt {
                key: receipt_key(target, text),
                state: DeliveryState::Unknown,
                ids: vec![],
                accepted: 0,
            };
            if !crate::task_scheduler::get_task_scheduler()
                .record_explicit_task_send(&task.task_id, &task.queue_id, session, receipt.clone())
                .await
            {
                return json!({"status":"failed","target":target,"items":[],"error":"Task execution has already ended"});
            }
            Some((task, session, receipt))
        } else {
            None
        };
        let result = send_text(adapter, target, &transport, text, None).await;
        if let Some((task, session, mut receipt)) = pending {
            let progress = match &result {
                Ok(p) | Err((p, _)) => p,
            };
            receipt.state = crate::task::notification::text_delivery_state(&result);
            receipt.accepted = progress.accepted;
            receipt.ids.clone_from(&progress.ids);
            crate::task_scheduler::get_task_scheduler()
                .record_explicit_task_send(&task.task_id, &task.queue_id, session, receipt)
                .await;
        }
        match result {
            Ok(progress) => {
                accepted += progress.accepted;
                items.push(
                    json!({"kind":"text","index":0,"status":"sent","messageIds":progress.ids}),
                );
            }
            Err((progress, error)) => {
                accepted += progress.accepted;
                items.push(json!({"kind":"text","index":0,"status":failure_status(&error),"messageIds":progress.ids,"error":error}));
                stopped = true;
            }
        }
    }
    for (index, attachment) in attachments.into_iter().enumerate() {
        if stopped {
            items.push(json!({"kind":"attachment","index":index,"status":"not_attempted"}));
            continue;
        }
        let mut progress = SendProgress::default();
        let result = match adapter {
            im::AnyAdapter::Feishu(feishu) => {
                // Captions are accepted text chunks on Feishu. Preserve their
                // receipts even when the subsequent attachment fails.
                let caption_result = if let Some(caption) = attachment.caption.as_deref() {
                    match send_text(adapter, target, &transport, caption, None).await {
                        Ok(sent) => {
                            progress = sent;
                            Ok(())
                        }
                        Err((sent, error)) => {
                            progress = sent;
                            Err(error)
                        }
                    }
                } else {
                    Ok(())
                };
                match caption_result {
                    Ok(()) => {
                        feishu
                            .send_channel_content(
                                target,
                                None,
                                Some((
                                    Arc::unwrap_or_clone(attachment.data),
                                    &attachment.name,
                                    attachment.image,
                                )),
                            )
                            .await
                    }
                    Err(error) => Err(error),
                }
            }
            _ if attachment.image => {
                adapter
                    .send_photo(
                        &transport,
                        Arc::unwrap_or_clone(attachment.data),
                        &attachment.name,
                        attachment.caption.as_deref(),
                    )
                    .await
            }
            _ => {
                adapter
                    .send_file(
                        &transport,
                        Arc::unwrap_or_clone(attachment.data),
                        &attachment.name,
                        im::ext_to_mime(&attachment.name),
                        attachment.caption.as_deref(),
                    )
                    .await
            }
        };
        accepted += progress.accepted;
        match result {
            Ok(id) => {
                accepted += 1;
                progress.ids.extend(id);
                items.push(json!({"kind":"attachment","index":index,"status":"sent","messageIds":progress.ids}));
            }
            Err(error) => {
                items.push(json!({"kind":"attachment","index":index,"status":failure_status(&error),"messageIds":progress.ids,"error":error}));
                stopped = true;
            }
        }
    }
    let sent = items.iter().filter(|item| item["status"] == "sent").count();
    let status = if sent == total {
        "sent"
    } else if accepted > 0 {
        "partial"
    } else if items.iter().any(|item| item["status"] == "unknown") {
        "unknown"
    } else {
        "failed"
    };
    json!({"status":status,"connection":{"channelId":channel.id,"platform":channel.platform.to_string()},"target":target,"items":items})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn primary_media_fans_out_with_independent_receipts_and_explicit_target_sends_once() {
        use axum::routing::post;
        use im::types::{ChannelDeliveryMode, ImPlatform};
        let (sent, mut calls) = tokio::sync::mpsc::unbounded_channel();
        let service = axum::Router::new().route(
            "/send-media",
            post(move |Json(body): Json<Value>| {
                let sent = sent.clone();
                async move {
                    let destination = body["chatId"].as_str().unwrap().to_owned();
                    sent.send(destination.clone()).unwrap();
                    if destination == "offline" {
                        StatusCode::SERVICE_UNAVAILABLE
                    } else {
                        StatusCode::OK
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let adapter = Arc::new(im::AnyAdapter::Bridge(Arc::new(
            im::bridge::BridgeAdapter::new("weixin".into(), listener.local_addr().unwrap().port()),
        )));
        let server =
            tauri::async_runtime::spawn(
                async move { axum::serve(listener, service).await.unwrap() },
            );
        let target = |id: &str| ChannelTarget {
            channel_id: "bot".into(),
            target_type: "user".into(),
            id: id.into(),
            id_type: "user_id".into(),
        };
        let scope = ResolvedChannelScope {
            channels: vec![ChannelCapability {
                id: "bot".into(),
                platform: ImPlatform::OpenClaw("weixin".into()),
                mode: ChannelDeliveryMode::ToolOnly,
                name: None,
                group_activation: None,
                agent_id: Some("a".into()),
                health_path: Default::default(),
            }],
            primary_bindings: Some(Vec::new()),
            team_primary: false,
            primary_agent_id: Some("a".into()),
            primary_live_targets: vec![target("offline"), target("online")],
            live_adapters: std::collections::HashMap::from([("bot".into(), adapter)]),
            binding: Some(target("offline")),
            session_key: None,
            source_type: None,
            binding_name: None,
        };
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("fixture.png");
        std::fs::write(&path, b"image").unwrap();
        let mut input = json!({"attachments":[{"path":path}]});
        let run = |v| send_primary_message(&scope, serde_json::from_value(v).unwrap(), dir.path(), None);
        let result = run(input.clone()).await.unwrap();
        assert_eq!(result["status"], "partial");
        assert_eq!(result["delivered"][0]["target"]["id"], "online");
        assert_eq!(result["failed"][0]["target"]["id"], "offline");
        assert_eq!(result["failed"][0]["status"], "unknown");
        let mut recipients = [calls.try_recv().unwrap(), calls.try_recv().unwrap()];
        recipients.sort();
        assert_eq!(recipients, ["offline", "online"]);
        input["channelId"] = json!("bot");
        assert!(run(input.clone()).await.is_err());
        input["target"] = json!({"type":"user","id":"explicit"});
        let explicit = run(input).await.unwrap();
        assert_eq!(explicit["status"], "sent");
        assert_eq!(calls.try_recv().unwrap(), "explicit");
        assert!(calls.try_recv().is_err());
        server.abort();
    }

    #[test]
    fn explicit_self_requires_content_and_unbound_missing_fields_explain_handoff() {
        assert!(validate_direct_content(None, &[]).is_err());
        assert!(validate_direct_content(Some("  "), &[]).is_err());
        assert!(validate_direct_content(Some("hi"), &[]).is_ok());
        assert!(validate_direct_content(
            None,
            &[AttachmentInput {
                path: "/tmp/a.txt".into(),
                caption: None
            }]
        )
        .is_ok());
        let input = serde_json::from_value(json!({"target":{}})).unwrap();
        assert_eq!(
            handoff_input_error(&input, true, true)["missingFields"],
            json!(["target.id", "text", "context", "channelId"])
        );
        for (kind, id_type, platform) in [
            ("", None, im::types::ImPlatform::Telegram),
            (
                "chat",
                None,
                im::types::ImPlatform::OpenClaw("qqbot".into()),
            ),
            (
                "user",
                Some("invalid".into()),
                im::types::ImPlatform::Telegram,
            ),
        ] {
            let error = resolve_target(
                Some(TargetInput {
                    kind: kind.into(),
                    id: "123".into(),
                    id_type,
                }),
                None,
                Some("bot".into()),
                &platform,
                "bot",
            )
            .unwrap_err();
            assert!(error.contains("myagents im send-message --help"), "{error}");
            assert!(error.contains("目标 Session"), "{error}");
        }
    }

    #[test]
    fn handoff_missing_fields_are_aggregated_without_defaulting_to_direct() {
        for (input, missing) in [
            (
                json!({"target":{}}),
                json!(["target.id", "text", "context"]),
            ),
            (
                json!({"context":"background"}),
                json!(["target.id", "text"]),
            ),
            (
                json!({"target":{"type":"user","id":"  "},"text":"hello"}),
                json!(["target.id", "context"]),
            ),
        ] {
            let input: MessageInput = serde_json::from_value(input).unwrap();
            let result = handoff_input_error(&input, true, false);
            assert_eq!(result["code"], "CHANNEL_HANDOFF_INPUT_INCOMPLETE");
            assert_eq!(result["missingFields"], missing);
            assert!(result["error"]
                .as_str()
                .unwrap()
                .contains("myagents im send-message --help"));
        }
    }

    #[tokio::test]
    async fn explicit_dingtalk_text_attempts_transport_instead_of_reporting_stream_noop_success() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tauri::async_runtime::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut bytes = [0; 2048];
            let count = stream.read(&mut bytes).await.unwrap();
            assert!(String::from_utf8_lossy(&bytes[..count])
                .starts_with("CONNECT api.dingtalk.com:443"));
            stream
                .write_all(
                    b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .await
                .unwrap();
        });
        let config: im::types::ImConfig = serde_json::from_value(json!({"platform":"dingtalk", "botToken":"", "allowedUsers":[], "permissionMode":"auto", "enabled":true, "dingtalkUseAiCard":false})).unwrap();
        let mut adapter = im::dingtalk::DingtalkAdapter::new(
            &config,
            tokio::sync::mpsc::channel(1).0,
            Arc::new(tokio::sync::RwLock::new(vec![])),
            tokio::sync::mpsc::channel(1).0,
            None,
            tokio::sync::mpsc::channel(1).0,
        );
        // All network is intercepted by the isolated loopback proxy, without credentials.
        adapter.set_test_http_client(
            crate::local_http::builder()
                .proxy(reqwest::Proxy::all(format!("http://{addr}")).unwrap())
                .build()
                .unwrap(),
        );
        let target = ChannelTarget {
            channel_id: "ding".into(),
            target_type: "user".into(),
            id: "staff".into(),
            id_type: "staff_id".into(),
        };
        let result = send_text(
            &im::AnyAdapter::Dingtalk(Arc::new(adapter)),
            &target,
            "staff",
            "hello",
            None,
        )
        .await;
        assert!(
            result.is_err(),
            "a stream no-op must not be reported as successful explicit sending"
        );
        let (progress, _) = result.err().unwrap();
        assert_eq!(progress.accepted, 0);
        tokio::time::timeout(std::time::Duration::from_secs(2), server)
            .await
            .unwrap()
            .unwrap();
    }

    #[test]
    fn dingtalk_binary_requests_fail_preflight_including_text_and_attachment_batches() {
        for image in [true, false] {
            let attachments = vec![PreparedAttachment {
                data: Arc::new(vec![1]),
                name: "media".into(),
                image,
                caption: None,
            }];
            assert!(
                validate_media_capability(&im::types::ImPlatform::Dingtalk, &attachments)
                    .unwrap_err()
                    .contains("No content was sent")
            );
            assert!(
                validate_media_capability(&im::types::ImPlatform::Telegram, &attachments).is_ok()
            );
        }
        assert!(validate_media_capability(&im::types::ImPlatform::Dingtalk, &[]).is_ok());
    }

    #[test]
    fn bound_user_target_infers_id_type_without_channel_or_session_input() {
        for (platform, expected) in [
            (im::types::ImPlatform::OpenClaw("wecom".into()), "userid"),
            (im::types::ImPlatform::OpenClaw("feishu".into()), "open_id"),
            (im::types::ImPlatform::OpenClaw("qqbot".into()), "openid"),
        ] {
            let bound = ChannelTarget {
                channel_id: "bot".into(),
                target_type: "chat".into(),
                id: "group".into(),
                id_type: "chatid".into(),
            };
            let target = resolve_target(
                Some(TargetInput {
                    kind: "user".into(),
                    id: "recipient".into(),
                    id_type: None,
                }),
                Some(bound),
                None,
                &platform,
                "bot",
            )
            .unwrap();
            assert_eq!(target.id_type, expected);
            assert_eq!(target.channel_id, "bot");
        }
    }

    #[test]
    fn explicit_user_uses_open_id_and_binding_cannot_switch_connections() {
        let bound = ChannelTarget {
            channel_id: "feishu-1".into(),
            target_type: "chat".into(),
            id: "chat-1".into(),
            id_type: "chat_id".into(),
        };
        let request = || {
            Some(TargetInput {
                kind: "user".into(),
                id: "ou_1".into(),
                id_type: None,
            })
        };
        let result = resolve_target(
            request(),
            Some(bound.clone()),
            None,
            &im::types::ImPlatform::Feishu,
            "feishu-1",
        )
        .unwrap();
        assert_eq!(result.id_type, "open_id");
        assert!(resolve_target(
            request(),
            Some(bound),
            Some("another".into()),
            &im::types::ImPlatform::Feishu,
            "feishu-1"
        )
        .is_err());
    }
}

/// Resolve the actual Session process and its binding on each read. A chat
/// fingerprint is safe to persist for equality checks, never an access token.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct HistoryContext {
    sidecar_id: String,
    origin_channel_id: Option<String>,
    origin_session_key: Option<String>,
    queue_id: Option<String>,
    task_id: Option<String>,
    target_task_id: Option<String>,
    observer_session_id: Option<String>,
    #[serde(default)]
    grants: Vec<String>,
}

// Retain the exact relationship, not a permanent personal grant. Only the
// owning device can re-derive this fingerprint from the current configuration.
fn primary_grant(session: &str, agent: &str, binding: &im::types::PrimaryImBinding) -> String {
    use sha2::{Digest, Sha256};
    let identity = json!([session, agent, binding.channel_id, binding.session_key, binding.source_id]);
    format!("bound:{session}:{:x}", Sha256::digest(identity.to_string().as_bytes()))
}

fn current_grant(grant: &str) -> bool {
    let Some((session,_)) = grant.strip_prefix("bound:").and_then(|s|s.rsplit_once(':')) else {
        return false;
    };
    let Some(agent) = im::primary_session::primary_agent_for_session(session) else {
        return false;
    };
    im::primary_session::primary_im_bindings_for_session(session)
        .is_some_and(|bindings| bindings.iter().any(|b| primary_grant(session,&agent,b)==grant))
}

fn history_binding(scope: &ResolvedChannelScope) -> Result<Option<String>, String> {
    use sha2::{Digest, Sha256};
    if scope.team_primary {
        return Ok(Some(im::primary_session::team_scope(scope.primary_agent_id.as_deref().ok_or("Unknown team")?)));
    }
    if scope.primary_bindings.is_some() {
        return Ok(Some("primary".to_string()));
    }
    let Some((target, key)) = scope.binding.as_ref().zip(scope.session_key.as_ref()) else { return Ok(None) };
    let channel = scope.channels.iter().find(|c| c.id == target.channel_id).ok_or("Unknown channel")?;
    let identity = json!([channel.agent_id, channel.id, key, scope.source_type, target.id]);
    Ok(Some(format!("peer:{:x}", Sha256::digest(identity.to_string().as_bytes()))))
}

pub(super) async fn history_context_handler(
    headers: HeaderMap, Json(request): Json<HistoryContext>,
) -> Json<Value> {
    let result = async {
        let source = caller(&headers, &request.sidecar_id)?;
        let origin = match (&request.origin_channel_id, &request.origin_session_key) {
            (None, None) => None,
            (Some(c), Some(k)) => Some((c.as_str(), k.as_str())),
            _ => return Err("Incomplete origin".to_string()),
        };
        let resolved = resolve_scope(get_agents(),get_im_bots(),&source.product_session_id,
            &source.workspace_path,ScopeRequest::TurnContext(origin)).await?;
        let live=resolved.binding.as_ref().zip(resolved.session_key.as_ref());
        if origin.is_some_and(|(c,k)|live.is_none_or(|(b,key)|c!=b.channel_id || k!=key)){
            return Err("Binding changed".to_string());
        }
        let grant = match (origin, &resolved.primary_bindings) {
            (Some((channel,key)),Some(bindings)) => {
                let agent = resolved.primary_agent_id.as_deref().ok_or("Unknown primary")?;
                let binding = bindings.iter().find(|b| b.channel_id==channel && b.session_key==key)
                    .ok_or("Unknown primary binding")?;
                Some(primary_grant(&source.product_session_id,agent,binding))
            }
            _ => None,
        };
        let bound = history_binding(&resolved)?;
        // A watch is delivered by the observed Sidecar. Re-resolve the
        // original observer instead of trusting its registration-time role.
        let observer = if let Some(id) = request.observer_session_id.as_deref() {
            let workspace = crate::session_metadata::persisted_session_workspace(id).ok_or("Observer missing")?;
            let scope = resolve_scope(get_agents(), get_im_bots(), id, std::path::Path::new(&workspace.agent_dir),
                ScopeRequest::TurnContext(None)).await?;
            history_binding(&scope)?
        } else { None };
        let inherited=if let Some(id)=request.task_id {
            let queue=request.queue_id.ok_or("Missing execution")?;
            crate::task_scheduler::get_task_scheduler().notification_policy_for_execution(
                &id,&queue,&source.product_session_id).await?;
            let task=crate::task::get_task_store().ok_or("Store unavailable")?.get(&id).await.ok_or("Task missing")?;
            Some(task.history_scope.unwrap_or_else(||"deny".into()))
        }else{None};
        let target_scope = if let Some(id) = request.target_task_id {
            crate::task::get_task_store().ok_or("Store unavailable")?.get(&id).await.and_then(|task| task.history_scope)
        } else {None};
        if request.grants.iter().any(|g| !current_grant(g))
            || inherited.as_deref().is_some_and(|g| g.starts_with("bound:") && !current_grant(g)) {
            return Err("History binding changed".into());
        }
        if caller(&headers,&request.sidecar_id)?.product_session_id!=source.product_session_id {
            return Err("Session changed".to_string());
        }
        Ok::<_,String>(json!({"ok":true,"sessionId":source.product_session_id,"binding":bound,"observerBinding":observer,"taskScope":inherited,"targetScope":target_scope,"grant":grant}))
    }.await;
    Json(result.unwrap_or_else(|_|json!({"ok":false,"code":"SESSION_HISTORY_UNAVAILABLE"})))
}
