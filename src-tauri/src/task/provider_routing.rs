use serde_json::Value;
use std::path::Path;
use std::sync::LazyLock;

use crate::config_io::read_config_json;

static PRESET_OWNERS: LazyLock<std::collections::HashMap<String, String>> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../src/shared/integrated-runtimes/preset-provider-owners.json"
    ))
    .expect("tested preset Provider execution owners")
});

/// Called only at save-time when Task has a Provider and no explicit Runtime.
/// Existing Tasks retain their frozen choice across config and credential changes.
pub(super) fn pin_runtime_for_provider_id(
    data_dir: &Path,
    workspace: &str,
    provider_id: &Option<String>,
    runtime: &mut Option<String>,
) -> Result<(), String> {
    let Some(id) = provider_id.as_deref().filter(|_| runtime.is_none()) else {
        return Ok(());
    };
    let config = read_config_json(&data_dir.join("config.json"))?;
    if config["disabledProviderIds"]
        .as_array()
        .is_some_and(|ids| ids.iter().any(|v| v.as_str() == Some(id)))
    {
        return Err(format!("Provider '{id}' is disabled"));
    }
    if id == "codex-sub" {
        return Err("Select the managed Codex Runtime for this Task".into());
    }
    let owner = match PRESET_OWNERS.get(id).map(String::as_str) {
        Some(owner) => owner,
        None => {
            if Path::new(id).file_name().and_then(|name| name.to_str()) != Some(id)
                || id.contains(['/', '\\'])
            {
                return Err(format!("Unknown Provider '{id}'"));
            }
            let provider =
                read_config_json(&data_dir.join("providers").join(format!("{id}.json")))?;
            if provider["id"].as_str() != Some(id) {
                return Err(format!("Unknown Provider '{id}'"));
            }
            if provider["type"].as_str() != Some("api")
                || provider["execution"]["kind"] == "runtime-backed"
            {
                return Err(format!(
                    "Provider '{id}' has no compatible Task execution route"
                ));
            }
            match (
                provider["apiProtocol"].as_str(),
                provider["upstreamFormat"].as_str(),
            ) {
                (None | Some("anthropic"), None | Some("chat_completions"))
                | (Some("openai"), None | Some("responses" | "chat_completions")) => "portable",
                _ => return Err(format!("Provider '{id}' declares an incompatible protocol")),
            }
        }
    };
    let engine = if owner == "builtin" {
        if !crate::runtime_distribution_policy::policy().allows_runtime("builtin", None) {
            return Err(format!("Provider '{id}' requires the Claude Agent SDK"));
        }
        "builtin".to_string()
    } else {
        let projects: Value = read_config_json(&data_dir.join("projects.json"))?;
        crate::sidecar::runtime_identity::task_integrated_runtime(
            &config,
            &projects,
            Path::new(workspace),
        )?
    };
    *runtime = Some(engine);
    Ok(())
}
