use serde::Serialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

#[derive(Serialize)]
#[serde(untagged)]
enum Step<'a> {
    Property(&'a str),
    Select { key: &'a str, values: &'a [&'a str] },
}

/// Rust decides whether the binding is current. The Sidecar only compares the
/// selected source records, under their file locks, before committing input.
#[derive(Serialize)]
struct Check<'a> {
    steps: &'a [Step<'a>],
    fields: &'a [&'a str],
}

impl Check<'_> {
    fn observe(&self, root: &Value) -> Value {
        let mut rows = vec![root];
        for step in self.steps {
            let members = rows.into_iter().flat_map(|row| {
                row.as_array()
                    .map(Vec::as_slice)
                    .unwrap_or_else(|| std::slice::from_ref(row))
            });
            rows = match step {
                Step::Property(name) => members.filter_map(|row| row.get(name)).collect(),
                Step::Select { key, values } => members
                    .filter(|row| {
                        row.get(key)
                            .and_then(Value::as_str)
                            .is_some_and(|id| values.contains(&id))
                    })
                    .collect(),
            };
        }
        Value::Array(
            rows.into_iter()
                .map(|row| {
                    Value::Array(
                        self.fields
                            .iter()
                            .map(|field| {
                                field
                                    .split('.')
                                    .try_fold(row, |value, key| value.get(key))
                                    .cloned()
                                    .unwrap_or(Value::Null)
                            })
                            .collect(),
                    )
                })
                .collect(),
        )
    }
}

pub(super) struct PeerEvidence<'a> {
    pub state: PathBuf,
    pub channel_id: &'a str,
    pub keys: &'a [&'a str],
}

pub(super) fn observe(
    agent: Option<&str>,
    peer: Option<&PeerEvidence<'_>>,
    heartbeat: bool,
) -> Result<Value, String> {
    use Step::{Property, Select};

    let root = dirs::home_dir()
        .ok_or("Cannot locate binding storage")?
        .join(".myagents");
    let mut files = Vec::new();
    let mut record = |path: &Path, checks: &[Check<'_>]| -> Result<(), String> {
        let file = path
            .strip_prefix(&root)
            .map_err(|error| error.to_string())?;
        let data: Value = match std::fs::read_to_string(path) {
            Ok(text) => serde_json::from_str(text.trim_start_matches('\u{feff}'))
                .map_err(|error| error.to_string())?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Value::Null,
            Err(error) => return Err(error.to_string()),
        };
        let values: Vec<_> = checks.iter().map(|check| check.observe(&data)).collect();
        files.push(json!({ "file": file, "checks": checks, "values": values }));
        Ok(())
    };
    let agent_id = agent.into_iter().collect::<Vec<_>>();
    record(
        &root.join("projects.json"),
        &[Check {
            steps: &[Select {
                key: "agentId",
                values: &agent_id,
            }],
            fields: &["id", "path", "purpose", "archivedAt", "hidden"],
        }],
    )?;
    let agent_row = [
        Property("agents"),
        Select {
            key: "id",
            values: &agent_id,
        },
    ];
    let mut config_checks = vec![Check {
        steps: &agent_row,
        fields: if heartbeat {
            &["enabled", "primarySessionId", "teamPrimary", "heartbeat.enabled", "teamHeartbeatIndependent"]
        } else {
            &["enabled", "primarySessionId", "teamPrimary"]
        },
    }];
    if let Some(peer) = peer {
        let channel = [peer.channel_id];
        let owners = [
            Property("agents"),
            Property("channels"),
            Select {
                key: "id",
                values: &channel,
            },
        ];
        let owned = [
            Property("agents"),
            Select {
                key: "id",
                values: &agent_id,
            },
            Property("channels"),
            Select {
                key: "id",
                values: &channel,
            },
        ];
        let bindings = [
            Property("agents"),
            Select {
                key: "id",
                values: &agent_id,
            },
            Property("primarySessionImBindings"),
            Select {
                key: "channelId",
                values: &channel,
            },
            Select {
                key: "sessionKey",
                values: peer.keys,
            },
        ];
        let bots = [
            Property("imBotConfigs"),
            Select {
                key: "id",
                values: &channel,
            },
        ];
        config_checks.extend([
            Check {
                steps: &owners,
                fields: &["id", "enabled", "type"],
            },
            Check {
                steps: &owned,
                fields: &["id"],
            },
            Check {
                steps: &bindings,
                fields: &["channelId", "sessionKey"],
            },
            Check {
                steps: &bots,
                fields: &["id", "enabled", "platform"],
            },
        ]);
        record(&root.join("config.json"), &config_checks)?;
        record(
            &peer.state,
            &[Check {
                steps: &[
                    Property("activeSessions"),
                    Select {
                        key: "sessionKey",
                        values: peer.keys,
                    },
                ],
                fields: &["sessionKey", "sessionId", "workspacePath"],
            }],
        )?;
    } else {
        record(&root.join("config.json"), &config_checks)?;
    }
    Ok(Value::Array(files))
}
