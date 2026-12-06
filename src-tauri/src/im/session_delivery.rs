use super::adapter::{ImAdapter, ImStreamAdapter};
use futures::future::join_all;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use super::{
    adapter,
    channel_messaging::ChannelCapability,
    types::{
        AgentConfigRust, AgentWorkspaceMode, ChannelConfigRust, ChannelDeliveryMode, ImPlatform,
        ImSourceType, PrimaryImBinding,
    },
    AnyAdapter, ManagedAgents, ManagedImBots,
};

#[derive(Clone)]
pub(crate) struct SessionChannelTarget {
    pub adapter: Arc<AnyAdapter>,
    pub chat_id: String,
    pub session_key: String,
    pub channel_id: String,
    pub source_type: ImSourceType,
    pub name: Option<String>,
}

type ChannelSnapshot = (
    String,
    Arc<AnyAdapter>,
    Arc<tokio::sync::Mutex<super::router::SessionRouter>>,
);

/// A configured primary peer follows the published pointer. While a mode exit
/// is cleaning those projections, hide them until the old pointer is cleared.
#[derive(Default)]
pub(crate) struct PrimaryPeerSessions(HashMap<String, HashMap<String, Option<String>>>);

impl PrimaryPeerSessions {
    pub(super) fn read() -> Self {
        Self::from_agents(&super::config_store::read_agent_configs_from_disk())
    }

    pub(super) fn scope_for_session(session_id: &str) -> (Self, Option<(String, Vec<PrimaryImBinding>)>) {
        let agents = super::config_store::read_agent_configs_from_disk();
        Self::snapshot(&agents, Some(session_id))
    }

    fn from_agents(agents: &[AgentConfigRust]) -> Self {
        Self::snapshot(agents, None).0
    }

    fn snapshot(agents: &[AgentConfigRust], session: Option<&str>) -> (Self, Option<(String, Vec<PrimaryImBinding>)>) {
        let mut by_channel = HashMap::<String, HashMap<String, Option<String>>>::new();
        let mut role = None;
        for agent in agents {
            let Some(session_id) = agent.primary_session_id.as_ref() else {
                continue;
            };
            if super::config_store::project_id_for_agent(&agent.id).is_none() {
                continue;
            }
            let personal = super::primary_session::effective_mode(&agent.id, agent.enabled)
                == AgentWorkspaceMode::PersonalProactive;
            let bindings = agent.primary_session_im_bindings.as_deref().unwrap_or_default();
            if personal && session == Some(session_id.as_str()) {
                role = Some((agent.id.clone(), bindings.to_vec()));
            }
            for binding in bindings.iter().filter(|binding| {
                agent.channels.iter().any(|channel| channel.id == binding.channel_id)
            }) {
                by_channel
                    .entry(binding.channel_id.clone())
                    .or_default()
                    .insert(binding.session_key.clone(), personal.then(|| session_id.clone()));
            }
        }
        (Self(by_channel), role)
    }

    pub(super) fn accepts(&self, channel_id: &str, session_key: &str, session_id: &str) -> bool {
        self.0
            .get(channel_id)
            .and_then(|peers| peers.get(session_key))
            .is_none_or(|current| current.as_deref() == Some(session_id))
    }
}

async fn find_in_snapshots(
    snapshots: Vec<ChannelSnapshot>,
    session_id: &str,
    primary: &PrimaryPeerSessions,
) -> Option<SessionChannelTarget> {
    for (channel_id, adapter, router) in snapshots {
        let router = router.lock().await;
        let peer = router
            .peer_sessions_iter()
            .find(|peer| {
                peer.session_id == session_id
                    && primary.accepts(&channel_id, &peer.session_key, session_id)
            })
            .map(|peer| {
                (
                    peer.source_id.clone(),
                    peer.session_key.clone(),
                    peer.source_type.clone(),
                    peer.source_display_name.clone(),
                )
            });
        drop(router);
        if let Some((chat_id, session_key, source_type, name)) = peer {
            return Some(SessionChannelTarget {
                adapter,
                chat_id,
                session_key,
                channel_id,
                source_type,
                name,
            });
        }
    }
    None
}

/// Tool resolution requires exact cardinality. The existing automatic router's
/// first-match behavior is intentionally not changed by this API.
pub(crate) async fn exact_live_bindings(
    agents: Option<&ManagedAgents>,
    im_bots: Option<&ManagedImBots>,
    session_id: &str,
    online_only: bool,
) -> (
    Vec<SessionChannelTarget>,
    std::collections::HashMap<String, Arc<AnyAdapter>>,
) {
    let mut snapshots = Vec::new();
    if let Some(agents) = agents {
        let agents = agents.lock().await;
        for agent in agents.values() {
            for (id, channel) in &agent.channels {
                snapshots.push((
                    id.clone(),
                    Arc::clone(&channel.bot_instance.adapter),
                    Arc::clone(&channel.bot_instance.router),
                    Arc::clone(&channel.bot_instance.health),
                ));
            }
        }
    }
    if let Some(bots) = im_bots {
        let bots = bots.lock().await;
        for (id, bot) in bots.iter() {
            if !snapshots.iter().any(|(existing, _, _, _)| existing == id) {
                snapshots.push((
                    id.clone(),
                    Arc::clone(&bot.adapter),
                    Arc::clone(&bot.router),
                    Arc::clone(&bot.health),
                ));
            }
        }
    }
    let mut live_channels = std::collections::HashMap::new();
    let mut bindings = Vec::new();
    for (channel_id, adapter, router, health) in snapshots {
        if online_only && health.get_state().await.status != super::types::ImStatus::Online {
            continue;
        }
        live_channels.insert(channel_id.clone(), adapter.clone());
        for peer in router
            .lock()
            .await
            .peer_sessions_iter()
            .filter(|peer| peer.session_id == session_id)
        {
            bindings.push(SessionChannelTarget {
                adapter: Arc::clone(&adapter),
                channel_id: channel_id.clone(),
                chat_id: peer.source_id.clone(),
                session_key: peer.session_key.clone(),
                source_type: peer.source_type.clone(),
                name: peer.source_display_name.clone(),
            });
        }
    }
    (bindings, live_channels)
}

pub(crate) fn ordered_primary_targets<'a>(
    live: &'a [SessionChannelTarget],
    bindings: &[PrimaryImBinding],
) -> Vec<&'a SessionChannelTarget> {
    bindings
        .iter()
        .filter_map(|binding| {
            live.iter().find(|target| {
                target.source_type == ImSourceType::Private
                    && target.channel_id == binding.channel_id
                    && target.session_key == binding.session_key
            })
        })
        .collect()
}

pub(crate) async fn primary_live_targets(
    agents: Option<&ManagedAgents>,
    bots: Option<&ManagedImBots>,
    session_id: &str,
    bindings: &[PrimaryImBinding],
) -> Vec<SessionChannelTarget> {
    if bindings.is_empty() {
        return Vec::new();
    }
    let (live, _) = exact_live_bindings(agents, bots, session_id, true).await;
    ordered_primary_targets(&live, bindings)
        .into_iter()
        .cloned()
        .collect()
}

async fn bound_ids_in_snapshots(
    snapshots: Vec<ChannelSnapshot>,
    primary: &PrimaryPeerSessions,
) -> Vec<String> {
    let mut session_ids = Vec::new();
    for (channel_id, _, router) in snapshots {
        let router = router.lock().await;
        if primary.0.contains_key(&channel_id) {
            session_ids.extend(
                router.peer_sessions_iter()
                    .filter(|peer| primary.accepts(&channel_id, &peer.session_key, &peer.session_id))
                    .map(|peer| peer.session_id.clone()),
            );
        } else {
            session_ids.extend(router.bound_session_ids());
        }
    }
    session_ids.sort();
    session_ids.dedup();
    session_ids
}

fn configured_channel_health_paths(agents: &[AgentConfigRust]) -> Vec<(String, PathBuf)> {
    let mut paths = agents
        .iter()
        .flat_map(|agent| {
            agent.channels.iter().map(move |channel| {
                (
                    channel.id.clone(),
                    super::health::agent_channel_health_path(&agent.id, &channel.id),
                )
            })
        })
        .collect::<Vec<_>>();
    paths.extend(
        super::config_store::read_im_configs_from_disk()
            .into_iter()
            .map(|(bot_id, _)| (bot_id.clone(), super::health::bot_health_path(&bot_id))),
    );
    paths
}

fn persisted_bound_session_ids(
    paths: impl IntoIterator<Item = (String, PathBuf)>,
    primary: &PrimaryPeerSessions,
) -> Vec<String> {
    let mut session_ids = paths
        .into_iter()
        .flat_map(|(channel_id, path)| {
            super::health::persisted_active_sessions(&path)
                .into_iter()
                .filter(move |peer| primary.accepts(&channel_id, &peer.session_key, &peer.session_id))
        })
        .filter_map(|peer| {
            let id = peer.session_id.trim();
            (!id.is_empty()).then(|| id.to_string())
        })
        .collect::<Vec<_>>();
    session_ids.sort();
    session_ids.dedup();
    session_ids
}

fn configured_bound_session_ids() -> Vec<String> {
    let agents = super::config_store::read_agent_configs_from_disk();
    let primary = PrimaryPeerSessions::from_agents(&agents);
    persisted_bound_session_ids(configured_channel_health_paths(&agents), &primary)
}

pub(crate) fn configured_session_binding_exists(session_id: &str) -> bool {
    configured_bound_session_ids()
        .iter()
        .any(|bound_id| bound_id == session_id)
}

pub(crate) async fn has_session_binding(
    agents: &ManagedAgents,
    im_bots: &ManagedImBots,
    session_id: &str,
) -> bool {
    configured_session_binding_exists(session_id)
        || find_channel_for_session(Some(agents), Some(im_bots), session_id)
            .await
            .is_some()
}

/// Resolve the live IM channel bound to a session without holding an outer
/// ManagedAgents/ManagedImBots lock across router awaits.
pub(crate) async fn find_channel_for_session(
    agents: Option<&ManagedAgents>,
    im_bots: Option<&ManagedImBots>,
    session_id: &str,
) -> Option<SessionChannelTarget> {
    let primary = PrimaryPeerSessions::read();
    if let Some(agents) = agents {
        let snapshots = {
            let agents = agents.lock().await;
            agents
                .values()
                .flat_map(|agent| {
                    agent.channels.iter().map(|(channel_id, channel)| {
                        (
                            channel_id.clone(),
                            Arc::clone(&channel.bot_instance.adapter),
                            Arc::clone(&channel.bot_instance.router),
                        )
                    })
                })
                .collect::<Vec<_>>()
        };
        if let Some(target) = find_in_snapshots(snapshots, session_id, &primary).await {
            return Some(target);
        }
    }

    if let Some(im_bots) = im_bots {
        let snapshots = {
            let bots = im_bots.lock().await;
            bots.iter()
                .map(|(bot_id, bot)| {
                    (
                        bot_id.clone(),
                        Arc::clone(&bot.adapter),
                        Arc::clone(&bot.router),
                    )
                })
                .collect::<Vec<_>>()
        };
        return find_in_snapshots(snapshots, session_id, &primary).await;
    }

    None
}

/// Snapshot every Session identity retained by an IM channel binding.
/// Bindings remain authoritative in channel health state while a channel is
/// stopped or temporarily detached for replacement, so neither an absent live
/// router nor an absent `SidecarOwner::Agent` permits transcript deletion.
pub(crate) async fn bound_session_ids(
    agents: &ManagedAgents,
    im_bots: &ManagedImBots,
) -> Vec<String> {
    let mut snapshots = {
        let agents = agents.lock().await;
        agents
            .values()
            .flat_map(|agent| {
                agent.channels.iter().map(|(channel_id, channel)| {
                    (
                        channel_id.clone(),
                        Arc::clone(&channel.bot_instance.adapter),
                        Arc::clone(&channel.bot_instance.router),
                    )
                })
            })
            .collect::<Vec<_>>()
    };
    {
        let bots = im_bots.lock().await;
        snapshots.extend(bots.iter().map(|(bot_id, bot)| {
            (
                bot_id.clone(),
                Arc::clone(&bot.adapter),
                Arc::clone(&bot.router),
            )
        }));
    }
    let agents = super::config_store::read_agent_configs_from_disk();
    let primary = PrimaryPeerSessions::from_agents(&agents);
    let mut session_ids = bound_ids_in_snapshots(snapshots, &primary).await;
    session_ids.extend(persisted_bound_session_ids(configured_channel_health_paths(&agents), &primary));
    session_ids.sort();
    session_ids.dedup();
    session_ids
}

#[derive(Clone, Copy)]
pub(crate) enum MirrorRole<'a> {
    DesktopUser,
    ImUser(&'a ImPlatform),
    Assistant,
}

fn mirror_user_prefix(
    role: MirrorRole<'_>,
    channels: &[ChannelConfigRust],
    origin_channel_id: Option<&str>,
) -> Option<String> {
    match role {
        MirrorRole::DesktopUser => Some("[From: 桌面端用户消息]".into()),
        MirrorRole::ImUser(platform) => {
            let origin = origin_channel_id
                .and_then(|id| channels.iter().find(|channel| channel.id == id));
            let channel_name = origin
                .and_then(|channel| channel.name.as_deref())
                .filter(|name| !name.trim().is_empty());
            Some(match channel_name {
                Some(name) => format!("[From: {name}的用户消息]"),
                None => {
                    let platform = origin.map_or(platform, |channel| &channel.channel_type);
                    format!("[From: {platform}的用户消息]")
                }
            })
        }
        MirrorRole::Assistant => None,
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MirrorImage {
    pub mime_type: String,
    #[serde(alias = "data")]
    pub data_base64: String,
}

impl MirrorImage {
    fn decode(&self) -> Option<(&'static str, Vec<u8>)> {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        const MAX_BYTES: usize = 5 * 1024 * 1024;
        // Same encoded bound as resolvedImagesToMirrorImages in im-mirror.ts.
        let ext = match self.mime_type.as_str() {
            "image/png" => "png",
            "image/jpeg" | "image/jpg" => "jpg",
            _ => return None,
        };
        if self.data_base64.len() > MAX_BYTES.div_ceil(3) * 4 + 64 {
            return None;
        }
        let bytes = STANDARD.decode(self.data_base64.trim()).ok()?;
        (bytes.len() <= MAX_BYTES).then_some((ext, bytes))
    }
}

#[derive(Default)]
struct MirrorReceipt {
    text_sent: bool,
    text_failed: bool,
    images_sent: usize,
    images_skipped: usize,
}

async fn mirror_to_target(
    target: &SessionChannelTarget,
    prefix: Option<&str>,
    text: &str,
    images: &[Option<(&str, Vec<u8>)>],
) -> MirrorReceipt {
    let mut receipt = MirrorReceipt::default();
    if !text.is_empty() {
        let result = match prefix {
            Some(prefix) => {
                target
                    .adapter
                    .send_message(&target.chat_id, &format!("{prefix}\n{text}"))
                    .await
            }
            None => push_assistant_text(target, text).await,
        };
        match result {
            Ok(()) => receipt.text_sent = true,
            Err(error) => {
                crate::ulog_warn!(
                    "[mirror] text failed channel={}: {}",
                    target.channel_id,
                    error
                );
                receipt.text_failed = true;
            }
        }
    }
    for (index, image) in images.iter().enumerate() {
        let Some((ext, bytes)) = image else {
            receipt.images_skipped += 1;
            continue;
        };
        let filename = format!("desktop-mirror-{index}.{ext}");
        let caption = prefix.filter(|_| index == 0 && !receipt.text_sent);
        match target
            .adapter
            .send_photo(&target.chat_id, bytes.clone(), &filename, caption)
            .await
        {
            Ok(_) => receipt.images_sent += 1,
            Err(error) => {
                crate::ulog_warn!(
                    "[mirror] image {} failed channel={}: {}",
                    index,
                    target.channel_id,
                    error
                );
                receipt.images_skipped += images.len() - index;
                break;
            }
        }
    }
    receipt
}

fn automatic_bindings(
    bindings: &[PrimaryImBinding],
    channels: &[ChannelCapability],
    exclude: Option<(&str, &str)>,
) -> Vec<PrimaryImBinding> {
    bindings
        .iter()
        .filter(|binding| {
            exclude != Some((&binding.channel_id, &binding.session_key))
                && channels.iter().any(|channel| {
                    channel.id == binding.channel_id && channel.mode.allows_automatic()
                })
        })
        .cloned()
        .collect()
}

pub(crate) async fn deliver_mirror_to_bindings(
    agents: Option<&ManagedAgents>,
    bots: Option<&ManagedImBots>,
    session_id: &str,
    role: MirrorRole<'_>,
    text: &str,
    images: &[MirrorImage],
    exclude_origin: Option<(&str, &str)>,
    channel_delivery_mode: ChannelDeliveryMode,
) -> Value {
    let (targets, prefix) = match super::primary_session::primary_config(session_id) {
        Some(primary) => {
            let bindings = primary
                .primary_session_im_bindings
                .as_deref()
                .unwrap_or_default();
            if exclude_origin.is_some_and(|origin| {
                !bindings
                    .iter()
                    .any(|b| (b.channel_id.as_str(), b.session_key.as_str()) == origin)
            }) {
                return json!({"mirrored":false});
            }
            let prefix =
                mirror_user_prefix(role, &primary.channels, exclude_origin.map(|(id, _)| id));
            let eligible = automatic_bindings(
                bindings,
                &super::channel_messaging::configured_channels(),
                exclude_origin,
            );
            (
                primary_live_targets(agents, bots, session_id, &eligible).await,
                prefix,
            )
        }
        None if exclude_origin.is_some() => return json!({"mirrored":false}),
        None if !channel_delivery_mode.allows_automatic() => {
            return json!({"mirrored":false, "reason":"tool_only"})
        }
        None => (
            find_channel_for_session(agents, bots, session_id)
                .await
                .into_iter()
                .collect(),
            mirror_user_prefix(role, &[], None),
        ),
    };
    if targets.is_empty() {
        return json!({"mirrored":false});
    }
    mirror_to_targets(targets, prefix.as_deref(), text, images).await
}

async fn mirror_to_targets(
    targets: Vec<SessionChannelTarget>,
    user_prefix: Option<&str>,
    text: &str,
    images: &[MirrorImage],
) -> Value {
    let images = Arc::new(images.iter().map(MirrorImage::decode).collect::<Vec<_>>());
    let text: Arc<str> = Arc::from(text);
    // Separate tasks also finish pending legs if the management caller times out.
    let tasks = targets.into_iter().map(|target| {
        let images = images.clone();
        let text = text.clone();
        let prefix = user_prefix.map(str::to_owned);
        tauri::async_runtime::spawn(async move {
            mirror_to_target(&target, prefix.as_deref(), &text, &images).await
        })
    });
    let mut receipts = Vec::new();
    for result in join_all(tasks).await {
        match result {
            Ok(receipt) => receipts.push(receipt),
            Err(error) => crate::ulog_warn!("[mirror] destination task failed: {}", error),
        }
    }
    let text_sent = receipts.iter().any(|r| r.text_sent);
    let images_sent = receipts.iter().map(|r| r.images_sent).sum::<usize>();
    json!({
        "mirrored": text_sent || images_sent > 0,
        "textSent": text_sent,
        "textFailed": receipts.iter().any(|r| r.text_failed),
        "imagesSent": images_sent,
        "imagesSkipped": receipts.iter().map(|r| r.images_skipped).sum::<usize>(),
    })
}

/// Automatic primary broadcasts settle independently on each configured route.
pub(crate) async fn push_assistant_text_to_targets(
    agents: Option<&ManagedAgents>,
    bots: Option<&ManagedImBots>,
    session_id: &str,
    text: &str,
    bindings: &[PrimaryImBinding],
) {
    let eligible = automatic_bindings(
        bindings,
        &super::channel_messaging::configured_channels(),
        None,
    );
    let targets = primary_live_targets(agents, bots, session_id, &eligible).await;
    if targets.len() < eligible.len() {
        crate::ulog_info!("[im-delivery] primary Session {} skipped {} unavailable route(s)",
            session_id, eligible.len() - targets.len());
    }
    let receipts = join_all(
        targets
            .iter()
            .map(|target| push_assistant_text(target, text)),
    )
    .await;
    let failures: Vec<_> = receipts.into_iter().filter_map(Result::err).collect();
    if !failures.is_empty() {
        let error = failures.join(", ");
        crate::ulog_warn!("[im-delivery] primary Session {session_id}: {error}");
    }
}

/// Push one completed assistant response through the original session's IM
/// channel. Returns false for desktop-only sessions.
pub(crate) async fn push_assistant_text_for_session(
    agents: Option<&ManagedAgents>,
    im_bots: Option<&ManagedImBots>,
    session_id: &str,
    text: &str,
) -> Result<bool, String> {
    if text.trim().is_empty() {
        return Ok(false);
    }
    let Some(target) = find_channel_for_session(agents, im_bots, session_id).await else {
        return Ok(false);
    };
    push_assistant_text(&target, text).await?;
    Ok(true)
}

pub(crate) async fn push_assistant_text(
    target: &SessionChannelTarget,
    text: &str,
) -> Result<(), String> {
    if should_suppress_silent_reply(&target.source_type, text) {
        return Ok(());
    }
    adapter::push_text_preferring_stream(target.adapter.as_ref(), &target.chat_id, text)
        .await
        .map_err(|error| {
            format!(
                "failed to push assistant response to channel {}: {}",
                target.channel_id, error
            )
        })
}

fn should_suppress_silent_reply(source_type: &ImSourceType, text: &str) -> bool {
    matches!(source_type, ImSourceType::Group) && matches!(text.trim(), "<NO_REPLY>" | "NO_REPLY")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn mirror_excludes_exact_origin_and_tool_only_but_delivers_past_a_failed_route() {
        use super::super::bridge::BridgeAdapter;
        use axum::{extract::Json, http::StatusCode, routing::post, Router};
        let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
        let concurrent = Arc::new(tokio::sync::Barrier::new(2));
        let service = Router::new().route(
            "/send-text",
            post(move |Json(value): Json<Value>| {
                let sent = sent.clone();
                let concurrent = concurrent.clone();
                async move {
                    tokio::time::timeout(std::time::Duration::from_secs(3), concurrent.wait())
                        .await
                        .expect("both destinations start independently");
                    let failed = value["chatId"] == "failed";
                    sent.send(value).unwrap();
                    if failed {
                        StatusCode::TOO_MANY_REQUESTS
                    } else {
                        StatusCode::OK
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let adapter = Arc::new(AnyAdapter::Bridge(Arc::new(BridgeAdapter::new(
            "test".into(),
            listener.local_addr().unwrap().port(),
        ))));
        let server =
            tauri::async_runtime::spawn(
                async move { axum::serve(listener, service).await.unwrap() },
            );
        let bindings: Vec<_> = [
            ("bot", "origin"),
            ("bot", "another"),
            ("muted", "peer"),
            ("another-bot", "failed"),
        ]
        .into_iter()
        .map(|(channel, key)| PrimaryImBinding {
            channel_id: channel.into(),
            session_key: key.into(),
            source_id: None,
        })
        .collect();
        let channels: Vec<_> = ["bot", "muted", "another-bot"]
            .iter()
            .map(|id| ChannelCapability {
                id: id.to_string(),
                platform: ImPlatform::Telegram,
                name: None,
                mode: if *id == "muted" {
                    ChannelDeliveryMode::ToolOnly
                } else {
                    ChannelDeliveryMode::Auto
                },
                group_activation: None,
                agent_id: None,
                health_path: Default::default(),
            })
            .collect();
        let eligible = automatic_bindings(&bindings, &channels, Some(("bot", "origin")));
        let targets: Vec<_> = eligible
            .into_iter()
            .map(|binding| SessionChannelTarget {
                adapter: adapter.clone(),
                channel_id: binding.channel_id,
                chat_id: binding.session_key.clone(),
                session_key: binding.session_key,
                source_type: ImSourceType::Private,
                name: None,
            })
            .collect();
        let primary: AgentConfigRust = serde_json::from_value(json!({
            "id": "agent",
            "name": "MyAgents-Regression",
            "enabled": true,
            "channels": [
                {"id": "another-bot", "type": "openclaw:wecom-openclaw-plugin", "name": "另一条企微", "enabled": true},
                {"id": "bot", "type": "openclaw:wecom-openclaw-plugin", "name": "企业微信", "enabled": true},
                {"id": "wechat", "type": "openclaw:openclaw-weixin", "name": "微信", "enabled": true},
                {"id": "unnamed", "type": "openclaw:openclaw-weixin", "name": " ", "enabled": true}
            ]
        }))
        .unwrap();
        let prefix = mirror_user_prefix(
            MirrorRole::ImUser(&ImPlatform::OpenClaw("wecom".into())),
            &primary.channels,
            Some("bot"),
        );
        assert_eq!(
            mirror_user_prefix(
                MirrorRole::ImUser(&ImPlatform::OpenClaw("weixin".into())),
                &primary.channels,
                Some("wechat"),
            )
            .as_deref(),
            Some("[From: 微信的用户消息]")
        );
        assert_eq!(
            mirror_user_prefix(
                MirrorRole::ImUser(&ImPlatform::Telegram),
                &primary.channels,
                Some("unnamed"),
            )
            .as_deref(),
            Some("[From: openclaw:openclaw-weixin的用户消息]")
        );
        assert_eq!(
            mirror_user_prefix(MirrorRole::DesktopUser, &primary.channels, None).as_deref(),
            Some("[From: 桌面端用户消息]")
        );
        assert!(mirror_user_prefix(MirrorRole::Assistant, &primary.channels, Some("bot")).is_none());
        let summary = mirror_to_targets(targets, prefix.as_deref(), "hello", &[]).await;
        assert_eq!(summary["textSent"], true);
        assert_eq!(summary["textFailed"], true);
        let calls = [received.try_recv().unwrap(), received.try_recv().unwrap()];
        assert!(received.try_recv().is_err());
        assert!(calls
            .iter()
            .all(|v| v["text"] == "[From: 企业微信的用户消息]\nhello"));
        assert!(calls.iter().any(|v| v["chatId"] == "another"));
        assert!(calls.iter().any(|v| v["chatId"] == "failed"));
        server.abort();
    }

    #[test]
    fn group_silent_reply_is_not_delivered() {
        assert!(should_suppress_silent_reply(
            &ImSourceType::Group,
            " <NO_REPLY> "
        ));
        assert!(!should_suppress_silent_reply(
            &ImSourceType::Private,
            "<NO_REPLY>"
        ));
        assert!(!should_suppress_silent_reply(
            &ImSourceType::Group,
            "Progress update"
        ));
    }

    #[test]
    fn persisted_bindings_survive_a_detached_channel_window() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("state.json");
        let mut state = super::super::types::ImHealthState::default();
        state.active_sessions = vec![super::super::types::ImActiveSession {
            session_key: "agent:a:weixin:private:u1".to_string(),
            session_id: "detached-session".to_string(),
            source_type: ImSourceType::Private,
            source_id: Some("u1".to_string()),
            source_display_name: None,
            last_sender_name: None,
            workspace_path: "/tmp/workspace".to_string(),
            message_count: 1,
            metadata_birth_pending: false,
            metadata_indexed: true,
            last_active: chrono::Utc::now().to_rfc3339(),
        }];
        std::fs::write(&path, serde_json::to_vec(&state).expect("serialize state"))
            .expect("write state");

        assert_eq!(
            persisted_bound_session_ids([("channel".into(), path.clone())], &PrimaryPeerSessions::default()),
            vec!["detached-session".to_string()]
        );
        let primary = PrimaryPeerSessions(HashMap::from([("channel".into(), HashMap::from([
            (state.active_sessions[0].session_key.clone(), Some("current-primary".into())),
        ]))]));
        assert!(persisted_bound_session_ids([("channel".into(), path.clone())], &primary).is_empty());
        assert_eq!(persisted_bound_session_ids([("other-channel".into(), path.clone())], &primary), vec!["detached-session"]);

        let channel = || super::super::channel_messaging::ChannelCapability {
            id: "channel".into(),
            platform: super::super::types::ImPlatform::Telegram,
            name: None,
            mode: ChannelDeliveryMode::Auto,
            group_activation: None,
            agent_id: None,
            health_path: path.clone(),
        };
        let resolve = |live: &[SessionChannelTarget]| {
            super::super::channel_messaging::resolve_scope_from_channels(
                vec![channel()], (live, &HashMap::new()), "detached-session",
                std::path::Path::new("/synthetic"), None, None, &primary,
            ).unwrap()
        };
        assert!(resolve(&[]).binding.is_none());
        let target = SessionChannelTarget {
            adapter: Arc::new(AnyAdapter::Bridge(Arc::new(super::super::bridge::BridgeAdapter::new("test".into(), 0)))),
            channel_id: "channel".into(),
            session_key: state.active_sessions[0].session_key.clone(),
            chat_id: "u1".into(),
            source_type: ImSourceType::Private,
            name: None,
        };
        assert!(resolve(std::slice::from_ref(&target)).binding.is_none());
        let unrelated_peer = SessionChannelTarget { session_key: "ordinary-peer".into(), ..target.clone() };
        assert_eq!(resolve(&[target, unrelated_peer]).session_key.as_deref(), Some("ordinary-peer"));
    }
}
