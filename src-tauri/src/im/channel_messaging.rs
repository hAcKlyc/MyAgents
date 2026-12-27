//! Channel send capability projection. Configuration and existing Session
//! bindings remain authoritative; this module owns no mutable state.
use super::{config_store, health, session_delivery, types::*, ManagedAgents, ManagedImBots};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ChannelTarget {
    pub channel_id: String,
    #[serde(rename = "type")]
    pub target_type: String,
    pub id: String,
    pub id_type: String,
}

pub(crate) struct ChannelCapability {
    pub id: String,
    pub platform: ImPlatform,
    pub name: Option<String>,
    pub mode: ChannelDeliveryMode,
    pub group_activation: Option<String>,
    pub agent_id: Option<String>,
    pub health_path: PathBuf,
}

pub(crate) fn configured_channels() -> Vec<ChannelCapability> {
    configured_channels_for_agents(config_store::read_agent_configs_from_disk())
}

fn configured_channels_for_agents(agents: Vec<super::types::AgentConfigRust>) -> Vec<ChannelCapability> {
    let mut channels = Vec::new();
    for agent in agents {
        for channel in agent.channels {
            channels.push(ChannelCapability {
                health_path: health::agent_channel_health_path(&agent.id, &channel.id),
                id: channel.id,
                platform: channel.channel_type,
                name: channel.name,
                mode: channel.message_delivery_mode,
                group_activation: channel.group_activation,
                agent_id: Some(agent.id.clone()),
            });
        }
    }
    for (id, config) in config_store::read_im_configs_from_disk() {
        if channels.iter().any(|channel| channel.id == id) {
            continue;
        }
        channels.push(ChannelCapability {
            health_path: health::bot_health_path(&id),
            id,
            platform: config.platform,
            name: config.name,
            mode: config.message_delivery_mode,
            group_activation: config.group_activation,
            agent_id: None,
        });
    }
    channels
}

/// Native DingTalk currently emits only filename/caption placeholders for
/// media. That is not attachment delivery and must not be advertised as such.
pub(crate) fn media_types(platform: &ImPlatform) -> &'static [&'static str] {
    match platform {
        ImPlatform::Dingtalk => &[],
        _ => &["image", "file"],
    }
}

pub(crate) fn target_types(platform: &ImPlatform) -> Value {
    match platform {
        ImPlatform::Telegram => {
            json!([{"type":"user","idTypes":["user_id"]},{"type":"chat","idTypes":["chat_id"]}])
        }
        ImPlatform::Feishu => {
            json!([{"type":"user","idTypes":["open_id"]},{"type":"chat","idTypes":["chat_id"]}])
        }
        ImPlatform::Dingtalk => {
            json!([{"type":"user","idTypes":["staff_id"]},{"type":"chat","idTypes":["conversation_id"]}])
        }
        ImPlatform::OpenClaw(id) => match id.trim_start_matches("openclaw:") {
            "openclaw-lark" | "feishu" => {
                json!([{"type":"user","idTypes":["open_id"]},{"type":"chat","idTypes":["chat_id"]}])
            }
            "wecom" | "wecom-openclaw-plugin" => {
                json!([{"type":"user","idTypes":["userid"]},{"type":"chat","idTypes":["chatid"]}])
            }
            "openclaw-weixin" | "weixin" => json!([{"type":"user","idTypes":["user_id"]}]),
            "qqbot" => {
                json!([{"type":"user","idTypes":["openid"]},{"type":"chat","idTypes":["group_openid","channel_id"]}])
            }
            _ => json!([]),
        },
    }
}

pub(crate) fn binding_target(
    channel: &ChannelCapability,
    id: &str,
    source: &ImSourceType,
) -> Result<ChannelTarget, String> {
    let group = matches!(source, ImSourceType::Group);
    let (kind, id_type, id) = match &channel.platform {
        ImPlatform::Telegram | ImPlatform::Feishu => ("chat", "chat_id", id),
        ImPlatform::Dingtalk => {
            if group {
                (
                    "chat",
                    "conversation_id",
                    id.strip_prefix("group:").unwrap_or(id),
                )
            } else {
                ("user", "staff_id", id)
            }
        }
        ImPlatform::OpenClaw(plugin) => match plugin.trim_start_matches("openclaw:") {
            "openclaw-lark" | "feishu" => {
                if group {
                    ("chat", "chat_id", id.strip_prefix("chat:").unwrap_or(id))
                } else {
                    ("user", "open_id", id.strip_prefix("user:").unwrap_or(id))
                }
            }
            "wecom" | "wecom-openclaw-plugin" => {
                if group {
                    ("chat", "chatid", id)
                } else {
                    ("user", "userid", id)
                }
            }
            "openclaw-weixin" | "weixin" => ("user", "user_id", id),
            "qqbot" => {
                if let Some(value) = id.strip_prefix("channel:") {
                    ("chat", "channel_id", value)
                } else if group {
                    (
                        "chat",
                        "group_openid",
                        id.strip_prefix("group:").unwrap_or(id),
                    )
                } else {
                    ("user", "openid", id.strip_prefix("c2c:").unwrap_or(id))
                }
            }
            _ => return Err("Unsupported channel target protocol".into()),
        },
    };
    Ok(ChannelTarget {
        channel_id: channel.id.clone(),
        target_type: kind.into(),
        id: id.into(),
        id_type: id_type.into(),
    })
}

pub(crate) struct ResolvedChannelScope {
    pub channels: Vec<ChannelCapability>,
    pub binding: Option<ChannelTarget>,
    pub primary_bindings: Option<Vec<PrimaryImBinding>>,
    pub team_primary: bool,
    pub primary_agent_id: Option<String>,
    pub primary_live_targets: Vec<ChannelTarget>,
    pub live_adapters: std::collections::HashMap<String, std::sync::Arc<super::AnyAdapter>>,
    pub session_key: Option<String>,
    pub source_type: Option<ImSourceType>,
    pub binding_name: Option<String>,
}

#[derive(Clone, Copy)]
pub(crate) enum ScopeRequest<'a> {
    /// Explicit sends require the entire default target projection to succeed.
    Strict,
    /// Turn discovery can omit untyped primary peers outside the exact origin.
    TurnContext(Option<(&'a str, &'a str)>),
}

pub(crate) async fn resolve_scope(
    agents: Option<&ManagedAgents>,
    bots: Option<&ManagedImBots>,
    session: &str,
    workspace: &Path,
    request: ScopeRequest<'_>,
) -> Result<ResolvedChannelScope, String> {
    let configured_agents = config_store::read_agent_configs_from_disk();
    let (primary_peers, role) = session_delivery::PrimaryPeerSessions::snapshot(&configured_agents, Some(session));
    let channels = configured_channels_for_agents(configured_agents);
    let (live, live_channels) =
        session_delivery::exact_live_bindings(agents, bots, session, role.is_some())
            .await;
    resolve_scope_from_channels(
        channels,
        (&live, &live_channels),
        session,
        workspace,
        role,
        request,
        &primary_peers,
    )
}

/// Resolve one coherent live snapshot against configured connection metadata.
/// Configuration collection stays in the caller so producer parity can be
/// tested with isolated inputs. Offline binding recovery keeps its existing path.
pub(crate) fn resolve_scope_from_channels(
    mut channels: Vec<ChannelCapability>,
    (live, live_channels): (
        &[session_delivery::SessionChannelTarget],
        &std::collections::HashMap<String, std::sync::Arc<super::AnyAdapter>>,
    ),
    session: &str,
    workspace: &Path,
    role: Option<session_delivery::PrimaryRole>,
    request: ScopeRequest<'_>,
    primary_peers: &session_delivery::PrimaryPeerSessions,
) -> Result<ResolvedChannelScope, String> {
    let origin = match request {
        ScopeRequest::TurnContext(origin) => origin,
        ScopeRequest::Strict => None,
    };
    let mut unique_ids = std::collections::HashSet::new();
    if channels
        .iter()
        .any(|channel| !unique_ids.insert(&channel.id))
    {
        return Err("Duplicate Channel IDs; resolve the configuration before sending.".into());
    }
    // Config owns installation/lifecycle metadata; the live adapter owns the
    // protocol exposed to Sessions, CLI capabilities and handoff envelopes.
    for channel in &mut channels {
        if let Some(adapter) = live_channels.get(&channel.id) {
            channel.platform = adapter.routing_platform()?;
        }
    }
    let team_primary = role.as_ref().is_some_and(|(_, _, team)| *team);
    let (primary_agent_id, primary_bindings) = role.map(|(agent, bindings, _)| (agent, bindings)).unzip();
    let live_targets = match &primary_bindings {
        Some(primary) => session_delivery::ordered_primary_targets(live, primary),
        None => live
            .iter()
            .filter(|target| primary_peers.accepts(&target.channel_id, &target.session_key, session))
            .collect(),
    };
    let mut bindings = Vec::new();
    for target in live_targets {
        if let Some(channel) = channels
            .iter()
            .find(|channel| channel.id == target.channel_id)
        {
            let typed_target = match binding_target(channel, &target.chat_id, &target.source_type) {
                Ok(target) => target,
                // The primary still owns this binding for automatic delivery. A plugin without
                // a typed send target cannot provide the turn's default explicit destination.
                Err(_)
                    if matches!(request, ScopeRequest::TurnContext(_))
                        && primary_bindings.is_some()
                        && origin != Some((target.channel_id.as_str(), target.session_key.as_str())) =>
                {
                    continue;
                }
                Err(error) => return Err(error),
            };
            bindings.push((
                typed_target,
                target.source_type.clone(),
                target.name.clone(),
                target.session_key.clone(),
            ));
        }
    }
    if primary_bindings.is_none() {
        for channel in channels.iter().filter(|channel| {
            !live_channels.contains_key(&channel.id)
                && !live.iter().any(|t| t.channel_id == channel.id)
        }) {
            for peer in health::persisted_active_sessions(&channel.health_path)
                .into_iter()
                .filter(|peer| {
                    peer.session_id == session
                        && primary_peers.accepts(&channel.id, &peer.session_key, session)
                })
            {
                let id = peer
                    .source_id
                    .ok_or("Binding has no exact destination; reconnect the channel.")?;
                bindings.push((
                    binding_target(channel, &id, &peer.source_type)?,
                    peer.source_type,
                    peer.source_display_name,
                    peer.session_key,
                ));
            }
        }
        if bindings.len() > 1 {
            return Err(
                "Ambiguous Session channel binding; resolve the duplicate binding before sending."
                    .into(),
            );
        }
    }
    let primary_live_targets = if primary_bindings.is_some() {
        bindings.iter().map(|(target, ..)| target.clone()).collect()
    } else {
        Vec::new()
    };
    let (binding, source_type, binding_name, session_key) = bindings
        .into_iter()
        .find(|(target, _, _, key)| {
            primary_bindings.is_none()
                || origin.is_none_or(|(channel, peer)| channel == target.channel_id && peer == key)
        })
        .map(|(target, source, name, key)| {
            let name = name.filter(|n| !n.trim().is_empty() && n != &target.id);
            (Some(target), Some(source), name, Some(key))
        })
        .unwrap_or_default();
    let bound_agent = binding
        .as_ref()
        .or_else(|| primary_live_targets.first())
        .and_then(|target| {
            channels
                .iter()
                .find(|channel| channel.id == target.channel_id)
        })
        .and_then(|channel| channel.agent_id.clone());
    let agent_id = match primary_agent_id.clone().or(bound_agent) {
        Some(agent) => Some(agent),
        None if binding.is_none() && !channels.is_empty() => {
            config_store::project_agent_for_workspace(workspace)?
        }
        None => None,
    };
    let channels: Vec<_> = channels
        .into_iter()
        .filter(|channel| {
            binding
                .as_ref()
                .is_some_and(|target| target.channel_id == channel.id)
                || (agent_id.is_some() && channel.agent_id == agent_id)
        })
        .collect();
    let live_adapters = channels
        .iter()
        .filter_map(|channel| {
            live_channels
                .get(&channel.id)
                .map(|adapter| (channel.id.clone(), adapter.clone()))
        })
        .collect();
    Ok(ResolvedChannelScope {
        channels,
        live_adapters,
        primary_live_targets,
        primary_bindings,
        primary_agent_id,
        team_primary,
        binding,
        source_type,
        binding_name,
        session_key,
    })
}

impl ResolvedChannelScope {
    /// This describes the current chat, independently of whether a previous
    /// mixed turn has permanently restricted the Session's history to "deny".
    pub(crate) fn history_binding(&self) -> Result<Option<String>, String> {
        use sha2::{Digest, Sha256};
        if self.team_primary {
            let agent = self.primary_agent_id.as_deref().ok_or("Unknown team")?;
            return Ok(Some(super::primary_session::team_scope(agent)));
        }
        if self.primary_bindings.is_some() {
            return Ok(Some("primary".to_string()));
        }
        let Some((target, key)) = self.binding.as_ref().zip(self.session_key.as_ref()) else {
            return Ok(None);
        };
        let channel = self
            .channels
            .iter()
            .find(|c| c.id == target.channel_id)
            .ok_or("Unknown channel")?;
        let identity = json!([
            channel.agent_id,
            channel.id,
            key,
            self.source_type,
            target.id
        ]);
        Ok(Some(format!(
            "peer:{:x}",
            Sha256::digest(identity.to_string().as_bytes())
        )))
    }

    pub fn projection(&self) -> Value {
        json!({"ok":true,"isTeamPrimary":self.team_primary,"isPrimarySession":self.primary_bindings.is_some(),"primaryBindings":self.primary_bindings.as_deref().unwrap_or_default(),"defaultTarget": self.binding,"conversationRef":self.binding.as_ref().zip(self.session_key.as_ref()).map(|(b,k)| json!({"channelId":b.channel_id,"sessionKey":k})),"sourceType":self.source_type,"bindingName":self.binding_name,"channels":self.channels.iter().map(|channel| json!({
            "channelId":channel.id,"platform":channel.platform.to_string(),"name":channel.name,"mode":channel.mode,
            "groupActivation":channel.group_activation.as_deref().unwrap_or("mention"),"targetTypes":target_types(&channel.platform),"mediaTypes":media_types(&channel.platform)
        })).collect::<Vec<_>>()})
    }
}

/// Bridge Lark ingress removes its destination prefix. Sending uses that
/// prefix, but Router identity must match the actual inbound chatId.
pub(crate) fn inbound_peer_id(platform: &ImPlatform, id: &str) -> String {
    match platform {
        ImPlatform::OpenClaw(plugin) if matches!(plugin.as_str(), "openclaw-lark" | "feishu") => id
            .strip_prefix("user:")
            .or_else(|| id.strip_prefix("chat:"))
            .unwrap_or(id)
            .to_string(),
        _ => id.to_string(),
    }
}

pub(crate) fn transport_target(platform: &ImPlatform, target: &ChannelTarget) -> String {
    match platform {
        ImPlatform::Dingtalk if target.target_type == "chat" => format!("group:{}", target.id),
        ImPlatform::OpenClaw(id) if matches!(id.as_str(), "openclaw-lark" | "feishu") => {
            format!("{}:{}", target.target_type, target.id)
        }
        ImPlatform::OpenClaw(id) if id == "qqbot" => format!(
            "{}:{}",
            match target.id_type.as_str() {
                "openid" => "c2c",
                "group_openid" => "group",
                _ => "channel",
            },
            target.id
        ),
        _ => target.id.clone(),
    }
}

/// Only for failures before a turn exists. Admitted turns use their frozen policy.
pub(crate) fn pending_delivery_mode(channel_id: &str) -> ChannelDeliveryMode {
    configured_channels()
        .into_iter()
        .find(|channel| channel.id == channel_id)
        .map(|channel| channel.mode)
        .unwrap_or_default()
}

#[cfg(test)]
mod primary_tests {
    use super::super::session_delivery::SessionChannelTarget;
    use super::*;
    use std::sync::Arc;

    #[test]
    fn desktop_only_primary_projects_identity_without_a_default_conversation() {
        let scope = resolve_scope_from_channels(
            Vec::new(),
            (&[], &Default::default()),
            "s",
            Path::new("/synthetic"),
            Some(("a".into(), Vec::new(), false)),
            ScopeRequest::TurnContext(None),
            &Default::default(),
        )
        .unwrap()
        .projection();
        assert_eq!(scope["isPrimarySession"], true);
        assert_eq!(scope["primaryBindings"], json!([]));
        assert_eq!(scope["defaultTarget"], Value::Null);
        assert_eq!(scope["conversationRef"], Value::Null);
    }

    #[test]
    fn primary_without_an_im_origin_keeps_untyped_plugin_bindings_without_a_default_target() {
        let channel_id = "fixture";
        let session_key = "private:local";
        let adapter = Arc::new(super::super::AnyAdapter::Bridge(Arc::new(
            super::super::bridge::BridgeAdapter::new(channel_id.into(), 0),
        )));
        let live = [SessionChannelTarget {
            adapter,
            chat_id: "local".into(),
            session_key: session_key.into(),
            channel_id: channel_id.into(),
            source_type: ImSourceType::Private,
            name: None,
        }];
        let resolve = |request| {
            resolve_scope_from_channels(
                vec![ChannelCapability {
                    id: channel_id.into(),
                    platform: ImPlatform::OpenClaw("fixture".into()),
                    name: None,
                    mode: ChannelDeliveryMode::Auto,
                    group_activation: None,
                    agent_id: Some("a".into()),
                    health_path: PathBuf::new(),
                }],
                (&live, &Default::default()),
                "s",
                Path::new("/synthetic"),
                Some((
                    "a".into(),
                    vec![PrimaryImBinding {
                        channel_id: channel_id.into(),
                        session_key: session_key.into(),
                        source_id: Some("local".into()),
                    }],
                    false,
                )),
                request,
                &Default::default(),
            )
        };
        let scope = resolve(ScopeRequest::TurnContext(None)).unwrap().projection();
        assert_eq!(scope["isPrimarySession"], true);
        assert_eq!(scope["primaryBindings"][0]["channelId"], channel_id);
        assert_eq!(scope["defaultTarget"], Value::Null);
        assert_eq!(scope["channels"][0]["targetTypes"], json!([]));
        for request in [
            ScopeRequest::Strict,
            ScopeRequest::TurnContext(Some((channel_id, session_key))),
        ] {
            assert_eq!(
                resolve(request).err().as_deref(),
                Some("Unsupported channel target protocol")
            );
        }
    }

    #[test]
    fn primary_scope_uses_exact_origin_and_config_order_ordinary_remains_unambiguous() {
        let adapter = Arc::new(super::super::AnyAdapter::Bridge(Arc::new(
            super::super::bridge::BridgeAdapter::new("test".into(), 0),
        )));
        let live: Vec<_> = ["a", "b", "other"]
            .iter()
            .map(|key| SessionChannelTarget {
                adapter: adapter.clone(),
                chat_id: format!("chat-{key}"),
                session_key: key.to_string(),
                channel_id: "bot".into(),
                source_type: ImSourceType::Private,
                name: None,
            })
            .collect();
        let primary: Vec<_> = ["b", "a", "absent"]
            .iter()
            .map(|key| PrimaryImBinding {
                channel_id: "bot".into(),
                session_key: key.to_string(),
                source_id: None,
            })
            .collect();
        let resolve = |bindings: Option<Vec<PrimaryImBinding>>, origin| {
            resolve_scope_from_channels(
                vec![ChannelCapability {
                    id: "bot".into(),
                    platform: ImPlatform::Telegram,
                    name: None,
                    mode: ChannelDeliveryMode::Auto,
                    group_activation: None,
                    agent_id: Some("a".into()),
                    health_path: PathBuf::new(),
                }],
                (&live, &Default::default()),
                "s",
                Path::new("/synthetic"),
                bindings.map(|bindings| ("a".into(), bindings, false)),
                ScopeRequest::TurnContext(origin),
                &Default::default(),
            )
        };
        let desktop = resolve(Some(primary.clone()), None).unwrap();
        assert_eq!(desktop.projection()["isPrimarySession"], true);
        assert_eq!(desktop.primary_live_targets.len(), 2);
        assert_eq!(desktop.session_key.as_deref(), Some("b"));
        let expired = resolve(Some(primary.clone()), Some(("bot", "other"))).unwrap();
        assert!(expired.binding.is_none());
        let inbound = resolve(Some(primary), Some(("bot", "a"))).unwrap();
        assert_eq!(inbound.binding.unwrap().id, "chat-a");
        assert!(resolve(None, None)
            .err()
            .unwrap()
            .contains("Ambiguous Session channel binding"));
    }
}
