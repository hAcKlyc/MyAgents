use std::collections::{BTreeSet, HashMap};
use std::path::Path;
use std::time::Duration;

use notify_debouncer_full::{new_debouncer, notify::RecursiveMode, DebounceEventResult};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter};

use crate::{ulog_info, ulog_warn};

const SESSION_METADATA_CHANGED_EVENT: &str = "session:metadata-changed";
const PROJECTION_DEBOUNCE_WINDOW: Duration = Duration::from_millis(300);
const WATCHER_RESTART_DELAY: Duration = Duration::from_secs(2);

fn sessions_path() -> Result<std::path::PathBuf, String> {
    crate::app_dirs::myagents_data_dir()
        .map(|dir| dir.join(crate::session_index::DIRECTORY))
        .ok_or_else(|| "无法定位 MyAgents 数据目录".to_string())
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionWorkspace {
    pub agent_dir: String,
    pub project_id: Option<String>,
    #[serde(default)]
    pub related_workspace_paths: Vec<String>,
}

fn persisted_session_row(session_id: &str) -> Option<Value> {
    crate::session_index::one(&crate::app_dirs::myagents_data_dir()?, session_id)
        .ok()
        .flatten()
}

pub(crate) fn persisted_history_scope(session_id: &str) -> Option<String> {
    persisted_session_row(session_id)?["historyScope"].as_str().map(str::to_owned)
}

pub(crate) fn persisted_session_workspace(session_id: &str) -> Option<SessionWorkspace> {
    serde_json::from_value(persisted_session_row(session_id)?).ok()
}

/// A legacy row can fall back to its recorded path only when it has no
/// explicit owner and is not owned by a registered Space Agent.
pub(crate) fn local_session_project_binding(session_id: &str) -> Option<Option<String>> {
    let Some(session) = persisted_session_row(session_id) else {
        return Some(None);
    };
    if session.pointer("/origin/kind").and_then(Value::as_str) == Some("registered-agent") {
        return Some(None);
    }
    session.get("projectId").map(|id| id.as_str().map(str::to_owned))
}

fn projects_catalog() -> Result<Value, String> {
    let path = sessions_path()?.with_file_name("projects.json");
    crate::config_io::read_config_json(&path)
}

fn catalog_workspace_dir<'a>(session: &Value, projects: Option<&'a Value>) -> Option<&'a str> {
    if session.pointer("/origin/kind").and_then(Value::as_str) == Some("registered-agent") {
        return None;
    }
    let owner = session.get("projectId")?.as_str()?;
    projects?
        .as_array()?
        .iter()
        .find(|project| project.get("id").and_then(Value::as_str) == Some(owner))?
        .get("path")?
        .as_str()
}

pub(crate) fn current_project_workspace(project_id: &str) -> Result<Option<SessionWorkspace>, String> {
    let path = sessions_path()?.with_file_name("projects.json");
    if !path.exists() { return Ok(None); }
    let catalog = crate::config_io::read_config_json(&path)?;
    let mut matches = catalog.as_array().ok_or("Workspace catalog is unavailable")?.iter()
        .filter(|row| row.get("id").and_then(Value::as_str) == Some(project_id));
    let Some(project) = matches.next() else { return Ok(None); };
    if matches.next().is_some() || project.get("hidden").and_then(Value::as_bool) == Some(true)
        || project.get("archivedAt").and_then(Value::as_str).is_some_and(|value| !value.is_empty()) {
        return Err("Agent workspace is unavailable".to_string());
    }
    let path = project.get("path").and_then(Value::as_str).ok_or("Agent workspace has no primary directory")?;
    validate_session_primary_directory(path)?;
    let related_workspace_paths = project.get("relatedWorkspacePaths").cloned()
        .map(serde_json::from_value).transpose().map_err(|error| error.to_string())?.unwrap_or_default();
    Ok(Some(SessionWorkspace {
        agent_dir: path.to_string(), project_id: Some(project_id.to_string()), related_workspace_paths,
    }))
}

pub(crate) fn validate_session_primary_directory(path: &str) -> Result<(), String> {
    validate_primary_directory(path, crate::app_dirs::myagents_data_dir().as_deref())
}

fn matches_saved_directory(canonical: &Path, saved: &Path) -> bool {
    let identity = |path: &Path| crate::cron_task::normalize_path(&path.to_string_lossy());
    let saved_identity = identity(saved);
    if identity(canonical) == saved_identity {
        return true;
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::MetadataExt;

        let mut expected = Path::new(&saved_identity);
        let clean: std::path::PathBuf = expected.components().collect();
        if !expected.is_absolute() || clean.as_os_str() != expected.as_os_str() {
            return false;
        }
        let mut actual = canonical;
        while expected != actual {
            let (Some(expected_parent), Some(actual_parent)) = (expected.parent(), actual.parent()) else {
                return false;
            };
            let (Ok(saved_entry), Ok(actual_entry)) =
                (std::fs::symlink_metadata(expected), std::fs::symlink_metadata(actual))
            else {
                return false;
            };
            if !saved_entry.is_dir() || (saved_entry.dev(), saved_entry.ino()) != (actual_entry.dev(), actual_entry.ino()) {
                return false;
            }
            expected = expected_parent;
            actual = actual_parent;
        }
        true
    }
    #[cfg(not(target_os = "macos"))]
    false
}

fn validate_primary_directory(path: &str, app_data_dir: Option<&Path>) -> Result<(), String> {
    let canonical = std::fs::canonicalize(path)
        .map(crate::commands::normalize_security_path)
        .map_err(|_| format!("Agent primary directory is unavailable: {path}"))?;
    if !canonical.is_dir() {
        return Err(format!("Agent primary directory is unavailable: {path}"));
    }
    let expected = crate::commands::normalize_security_path(Path::new(path).to_path_buf());
    let identity = |path: &Path| crate::cron_task::normalize_path(&path.to_string_lossy());
    let saved_identity = identity(&expected);
    #[cfg(target_os = "macos")]
    let expected = ["tmp", "var"].into_iter()
        .find(|alias| expected.starts_with(Path::new("/").join(alias)))
        .map(|_| Path::new("/private").join(path.trim_start_matches('/')))
        .unwrap_or(expected);
    if matches_saved_directory(&canonical, &expected) {
        return Ok(());
    }
    // Same admission policy as Node's assertSessionPrimaryDirectory.
    if let Some(dir) = app_data_dir {
        if saved_identity == identity(dir) {
            return Ok(());
        }
        let saved = Path::new(path);
        if let (Some(parent), Some(name)) = (saved.parent(), saved.file_name()) {
            let parent = crate::commands::normalize_security_path(parent.to_path_buf());
            if parent.parent().is_some_and(|root| identity(root) == identity(dir)) {
                if let Ok(physical) = std::fs::canonicalize(dir) {
                    let physical = crate::commands::normalize_security_path(physical);
                    if let Some(parent_name) = parent.file_name() {
                        if matches_saved_directory(&canonical, &physical.join("projects").join(name))
                            && matches_saved_directory(&canonical, &physical.join(parent_name).join(name))
                        {
                            return Ok(());
                        }
                    }
                }
            }
        }
    }
    Err(format!(
        "Agent primary directory no longer resolves to its saved location: {path}"
    ))
}

pub(crate) fn redact_session_metadata(mut session: Value) -> Option<Value> {
    crate::mcp_selection::normalize_mcp_selection_field(&mut session);
    let obj = session.as_object_mut()?;
    // Match Node's session-metadata-wire projection. Execution markers are
    // private to recovery and should not invalidate the visible history.
    obj.remove("pendingBrowserExecutions");
    if obj
        .get("materializationState")
        .and_then(Value::as_str)
        .is_some_and(|state| state == "prepared")
    {
        return None;
    }
    if obj.contains_key("providerEnvJson") {
        obj.insert(
            "providerEnvJson".to_string(),
            Value::String("[redacted]".to_string()),
        );
    }
    if let Some(stats) = obj.get_mut("stats").and_then(Value::as_object_mut) {
        if let Some(turn_count) = stats.remove("messageCount") {
            stats.insert("turnCount".to_string(), turn_count);
        }
    }
    crate::session_tags::project_sanitized_session_user_tags(obj);
    Some(session)
}

fn read_session_metadata(
    agent_dir: Option<String>,
    session_ids: Option<BTreeSet<String>>,
) -> Result<Vec<Value>, String> {
    let path = sessions_path()?;
    read_session_metadata_from(&path, agent_dir, session_ids)
}

fn read_session_metadata_from(
    path: &Path,
    agent_dir: Option<String>,
    session_ids: Option<BTreeSet<String>>,
) -> Result<Vec<Value>, String> {
    let sessions_dir = path.parent().unwrap_or(Path::new(".")).join("sessions");
    let agent_dir_identity = agent_dir
        .as_deref()
        .map(crate::cron_task::normalize_path)
        .filter(|value| !value.is_empty());
    let projects = agent_dir_identity.as_ref().and_then(|_| {
        crate::config_io::read_config_json(&path.with_file_name("projects.json")).ok()
    });

    let owners = agent_dir_identity.as_ref().map(|dir| {
        projects
            .as_ref()
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|p| {
                p["path"]
                    .as_str()
                    .is_some_and(|path| crate::cron_task::normalize_path(path) == *dir)
            })
            .filter_map(|p| p["id"].as_str())
            .collect::<Vec<_>>()
    });
    let sessions = crate::session_index::list(
        path.parent().ok_or("Missing data directory")?,
        session_ids.as_ref(),
        owners.as_deref(),
    )?;
    let mut out = Vec::with_capacity(sessions.len());
    for session in sessions {
        if let Some(ids) = &session_ids {
            if !session
                .get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| ids.contains(id))
            {
                continue;
            }
        }
        if let Some(expected) = agent_dir_identity.as_deref() {
            if session.pointer("/origin/kind").and_then(Value::as_str) == Some("registered-agent") {
                continue;
            }
            let current = match session.get("projectId") {
                Some(_) => catalog_workspace_dir(&session, projects.as_ref()),
                None => session.get("agentDir").and_then(Value::as_str),
            }.map(crate::cron_task::normalize_path);
            if current.as_deref() != Some(expected) {
                continue;
            }
        }
        if !crate::session_visibility::is_history_visible_session(&session, &sessions_dir) {
            continue;
        }
        if let Some(redacted) = redact_session_metadata(session) {
            out.push(redacted);
        }
    }
    Ok(out)
}

/// Lightweight Session metadata, optionally scoped by workspace or exact IDs.
/// This read is independent of the global Node sidecar.
#[tauri::command]
#[allow(non_snake_case)]
pub async fn cmd_list_session_metadata(
    agentDir: Option<String>,
    sessionIds: Option<BTreeSet<String>>,
) -> Result<Vec<Value>, String> {
    tauri::async_runtime::spawn_blocking(move || read_session_metadata(agentDir, sessionIds))
        .await
        .map_err(|e| format!("读取会话元数据任务失败：{}", e))?
}

type SessionProjectionSnapshot = HashMap<String, Value>;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionMetadataChangedPayload {
    agent_dirs: Vec<String>,
}

fn projection_snapshot(sessions: Vec<Value>) -> SessionProjectionSnapshot {
    sessions
        .into_iter()
        .filter_map(|session| {
            let id = session.get("id")?.as_str()?.to_string();
            Some((id, session))
        })
        .collect()
}

/// Return `None` when the visible Session projection is unchanged. `Some([])`
/// is meaningful: a malformed historical row can change without carrying an
/// agentDir, in which case the renderer conservatively invalidates all loaded
/// workspace slices.
fn changed_agent_dirs(
    previous: &SessionProjectionSnapshot,
    current: &SessionProjectionSnapshot,
    projects: Option<&Value>,
) -> Option<Vec<String>> {
    let mut changed = false;
    let mut agent_dirs = BTreeSet::new();
    let mut add_workspace_dirs = |session: &Value| {
        if let Some(agent_dir) = session.get("agentDir").and_then(Value::as_str) {
            agent_dirs.insert(agent_dir.to_string());
        }
        if let Some(agent_dir) = catalog_workspace_dir(session, projects) {
            agent_dirs.insert(agent_dir.to_string());
        }
    };

    for (id, current_session) in current {
        if previous.get(id) == Some(current_session) {
            continue;
        }
        changed = true;
        add_workspace_dirs(current_session);
        if let Some(previous_session) = previous.get(id) {
            add_workspace_dirs(previous_session);
        }
    }

    for (id, previous_session) in previous {
        if current.contains_key(id) {
            continue;
        }
        changed = true;
        add_workspace_dirs(previous_session);
    }

    changed.then(|| agent_dirs.into_iter().collect())
}

fn changed_agent_dirs_from_baseline(
    previous: Option<&SessionProjectionSnapshot>,
    current: &SessionProjectionSnapshot,
    projects: Option<&Value>,
) -> Option<Vec<String>> {
    match previous {
        Some(previous) => changed_agent_dirs(previous, current, projects),
        // Unknown is not the same state as an empty projection. We cannot
        // recover old workspace identities after a failed baseline read, so
        // the first successful read must invalidate every loaded slice even
        // when the repaired projection is empty.
        None => Some(Vec::new()),
    }
}

fn is_session_projection_path(path: &Path) -> bool {
    let Some(file_name) = path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    if crate::session_index::is_index_file(path) {
        return true;
    }
    file_name.ends_with(".jsonl")
        && path
            .parent()
            .and_then(|parent| parent.file_name())
            .and_then(|name| name.to_str())
            == Some("sessions")
}

fn run_session_metadata_watcher(app_handle: AppHandle) -> Result<(), String> {
    let sessions_file = sessions_path()?;
    let data_dir = sessions_file
        .parent()
        .ok_or_else(|| "会话数据库缺少父目录".to_string())?
        .to_path_buf();
    let observer = crate::session_index::observer(&data_dir)?;
    let mut first_snapshot = crate::session_index::needs_first_snapshot(&observer);
    let sessions_dir = data_dir.join("sessions");
    std::fs::create_dir_all(&sessions_dir)
        .map_err(|error| format!("创建 Session 目录失败：{}", error))?;

    let (tx, rx) = std::sync::mpsc::channel::<DebounceEventResult>();
    let mut debouncer = new_debouncer(PROJECTION_DEBOUNCE_WINDOW, None, tx)
        .map_err(|error| format!("创建 Session metadata watcher 失败：{}", error))?;
    debouncer
        .watch(&sessions_dir, RecursiveMode::NonRecursive)
        .map_err(|error| format!("监听 Session 消息目录失败：{}", error))?;
    debouncer
        .watch(&sessions_file, RecursiveMode::NonRecursive)
        .map_err(|error| format!("监听会话数据库 失败：{}", error))?;

    let mut version = None;
    let mut snapshot = match crate::session_index::changes(&data_dir, None, &Default::default())
        .map(|changes| {
            version = Some(changes.version);
            projection_snapshot(
                changes
                    .rows
                    .into_iter()
                    .filter(|row| {
                        crate::session_visibility::is_history_visible_session(row, &sessions_dir)
                    })
                    .filter_map(redact_session_metadata)
                    .collect(),
            )
        }) {
        Ok(snapshot) => Some(snapshot),
        Err(error) => {
            // The observer must outlive a corrupt or temporarily unreadable
            // startup file. Keep the baseline explicitly unknown so the first
            // successful repair broadly invalidates even if it recovers to an
            // empty projection.
            ulog_warn!(
                "[session-metadata] initial projection read failed; waiting for repair: {}",
                error
            );
            None
        }
    };
    ulog_info!(
        "[session-metadata] projection watcher started (debounce={:?})",
        PROJECTION_DEBOUNCE_WINDOW
    );
    // The OS watcher has no pre-registration replay. Emit a broad readiness
    // invalidation after watches + baseline are established so a renderer that
    // already reconciled before this thread armed cannot retain that old read.
    // If no renderer listener exists yet, its post-registration catch-up reads
    // the same persisted authority instead.
    if let Err(error) = app_handle.emit(
        SESSION_METADATA_CHANGED_EVENT,
        SessionMetadataChangedPayload {
            agent_dirs: Vec::new(),
        },
    ) {
        ulog_warn!(
            "[session-metadata] projection-ready event emit failed: {}",
            error
        );
    }

    loop {
        // Empty installs have no previous history to fall back on. Publish
        // once from this background watcher on the first visible projection.
        if first_snapshot && snapshot.as_ref().is_some_and(|rows| !rows.is_empty()) {
            first_snapshot = false;
            if let Ok(_permit) = crate::sidecar::begin_lifecycle_spawn_permit() {
                if crate::session_index::publish_compatibility_snapshot().is_err() {
                    ulog_warn!("[session-metadata] first compatibility snapshot deferred to exit");
                }
            }
        }
        let mut touched = std::collections::HashSet::new();
        match rx.recv_timeout(Duration::from_secs(5)) {
            Ok(Ok(events)) => {
                if events.iter().any(|event| event.event.need_rescan()) {
                    version = None;
                } else {
                    let mut relevant = false;
                    for path in events
                        .iter()
                        .flat_map(|e| {
                            e.event.paths.iter().filter(move |path| {
                                !crate::session_index::ignore_access(e.event.kind, path)
                            })
                        })
                        .filter(|p| is_session_projection_path(p))
                    {
                        relevant = true;
                        if path.extension().is_some_and(|v| v == "jsonl") {
                            if let Some(id) = path.file_stem().and_then(|s| s.to_str()) {
                                touched.insert(id.to_string());
                            }
                        }
                    }
                    if !relevant {
                        continue;
                    }
                }
            }
            Ok(Err(_)) => version = None,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
        }
        let mut changes = match crate::session_index::changes(&data_dir, version.as_ref(), &touched)
        {
            Ok(changes) => changes,
            Err(error) => {
                version = None;
                ulog_warn!("[session-metadata] projection read failed: {}", error);
                continue;
            }
        };
        if changes.selected.as_ref().is_some_and(|ids| ids.is_empty()) {
            continue;
        }
        let current = projection_snapshot(
            changes
                .rows
                .into_iter()
                .filter(|row| {
                    crate::session_visibility::is_history_visible_session(row, &sessions_dir)
                })
                .filter_map(redact_session_metadata)
                .collect(),
        );
        let previous = changes.selected.as_mut().and_then(|selection| {
            snapshot.as_ref().map(|old| {
                selection.include_deleted(old);
                selection
                    .touched
                    .iter()
                    .filter_map(|id| old.get(id).map(|row| (id.clone(), row.clone())))
                    .collect()
            })
        });
        let projects = projects_catalog().ok();
        if let Some(agent_dirs) = changed_agent_dirs_from_baseline(
            previous.as_ref().or(snapshot.as_ref()),
            &current,
            projects.as_ref(),
        ) {
            if let Err(error) = app_handle.emit(
                SESSION_METADATA_CHANGED_EVENT,
                SessionMetadataChangedPayload { agent_dirs },
            ) {
                ulog_warn!("[session-metadata] projection event emit failed: {}", error);
                version = None;
                continue;
            }
        }
        if let (Some(ids), Some(old)) = (changes.selected, &mut snapshot) {
            for id in ids.touched {
                old.remove(&id);
            }
            old.extend(current);
        } else {
            snapshot = Some(current);
        }
        version = Some(changes.version);
    }

    drop(debouncer);
    Ok(())
}

/// Observe the authoritative history-visible Session projection independently
/// from any Sidecar, Runtime, channel, or search-index lifecycle. This watcher
/// is intentionally separate from the 5s Tantivy watcher: navigation freshness
/// needs a short debounce and must remain available if the derived search index
/// cannot initialize.
pub fn spawn_session_metadata_watcher(app_handle: AppHandle) {
    if let Err(error) = std::thread::Builder::new()
        .name("session-metadata-watcher".to_string())
        .spawn(move || loop {
            match run_session_metadata_watcher(app_handle.clone()) {
                Ok(()) => {
                    ulog_warn!("[session-metadata] projection watcher stopped unexpectedly")
                }
                Err(error) => {
                    ulog_warn!(
                        "[session-metadata] projection watcher terminated: {}",
                        error
                    );
                }
            }

            // OS watch resources can fail transiently (for example Linux
            // inotify exhaustion). This dedicated app-lifetime thread owns
            // re-arming; every successful run emits the broad ready event, so
            // writes during downtime reconcile without a replay protocol.
            std::thread::sleep(WATCHER_RESTART_DELAY);
        })
    {
        ulog_warn!(
            "[session-metadata] failed to spawn projection watcher: {}",
            error
        );
    }
}

#[cfg(test)]
mod tests {
    use super::{
        changed_agent_dirs, changed_agent_dirs_from_baseline, is_session_projection_path,
        projection_snapshot, read_session_metadata_from, redact_session_metadata,
        SessionProjectionSnapshot,
    };
    use serde_json::{json, Value};
    use std::path::Path;

    #[test]
    fn exact_lookup_finds_moved_session_without_its_workspace_slice() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sessions.sqlite");
        let moved = json!({"id":"moved", "agentDir":"/work/old", "projectId":"owner"});
        let other = json!({"id":"other", "agentDir":"/work/old"});
        let prepared = json!({"id":"draft", "agentDir":"/work/old", "materializationState":"prepared"});
        crate::session_index::seed(dir.path(), &json!([moved, other, prepared]));
        std::fs::write(path.with_file_name("projects.json"), json!([
            {"id":"owner", "path":"/work/current"},
        ]).to_string()).unwrap();

        let exact = read_session_metadata_from(
            &path,
            None,
            Some(["moved".to_string(), "draft".to_string()].into_iter().collect()),
        ).unwrap();
        assert_eq!(exact, vec![moved]);
        assert_eq!(read_session_metadata_from(&path, Some("/work/old".into()), None).unwrap(), vec![other]);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn accepts_saved_spelling_on_a_case_insensitive_volume() {
        let root = tempfile::tempdir().unwrap();
        let canonical = std::fs::canonicalize(root.path()).unwrap();
        let directory = canonical.join("Workspace/ΟΣ");
        std::fs::create_dir_all(&directory).unwrap();
        let saved = canonical.join("workspace/οσ");
        if std::fs::canonicalize(&saved).is_ok() {
            assert!(super::validate_primary_directory(saved.to_str().unwrap(), None).is_ok());
        } else {
            std::fs::create_dir_all(&saved).unwrap();
            assert!(!super::matches_saved_directory(&directory, &saved));
        }

        let alias = canonical.join("Alias");
        std::os::unix::fs::symlink(&directory, &alias).unwrap();
        assert!(!super::matches_saved_directory(&canonical.join("alias"), &alias));
    }

    #[cfg(unix)]
    #[test]
    fn only_the_app_owned_logical_root_accepts_redirection() {
        let root = tempfile::tempdir().unwrap();
        let physical = root.path().join("physical");
        let data_dir = root.path().join(".myagents");
        let other_alias = root.path().join("other-workspace");
        std::fs::create_dir(&physical).unwrap();
        std::fs::create_dir_all(physical.join("projects/mino")).unwrap();
        std::os::unix::fs::symlink(&physical, &data_dir).unwrap();
        std::os::unix::fs::symlink(&physical, &other_alias).unwrap();

        assert!(super::validate_primary_directory(data_dir.to_str().unwrap(), Some(&data_dir)).is_ok());
        let mino = data_dir.join("projects/mino");
        assert!(super::validate_primary_directory(mino.to_str().unwrap(), Some(&data_dir)).is_ok());
        #[cfg(target_os = "macos")]
        {
            let mixed_case = data_dir.join("Projects/Mino");
            if mixed_case.is_dir() {
                assert!(super::validate_primary_directory(mixed_case.to_str().unwrap(), Some(&data_dir)).is_ok());
            }
        }
        std::fs::remove_dir(&mino).unwrap();
        std::os::unix::fs::symlink(root.path(), &mino).unwrap();
        assert!(super::validate_primary_directory(mino.to_str().unwrap(), Some(&data_dir))
            .unwrap_err().contains("no longer resolves"));
        assert!(super::validate_primary_directory(other_alias.to_str().unwrap(), Some(&data_dir))
            .unwrap_err().contains("no longer resolves"));
        std::fs::remove_dir_all(&physical).unwrap();
        assert!(super::validate_primary_directory(data_dir.to_str().unwrap(), Some(&data_dir))
            .unwrap_err().contains("unavailable"));
    }

    #[test]
    fn projects_legacy_mcp_selection_without_changing_snapshot_authority() {
        let value = redact_session_metadata(json!({
            "id": "session-1",
            "configSnapshotAt": "frozen",
            "mcpEnabledServers": "[playwright,tavily-search]"
        }))
        .unwrap();
        assert_eq!(value["configSnapshotAt"], "frozen");
        assert_eq!(
            value["mcpEnabledServers"],
            json!(["playwright", "tavily-search"])
        );
    }

    #[test]
    fn browser_execution_markers_do_not_change_the_client_projection() {
        let row = json!({"id": "s", "agentDir": "/workspace"});
        let mut pending = row.clone();
        pending["pendingBrowserExecutions"] = json!(["turn-id"]);
        let projected = redact_session_metadata(pending).unwrap();
        assert_eq!(projected, row);
        assert_eq!(
            changed_agent_dirs(
                &projection_snapshot(vec![row]),
                &projection_snapshot(vec![projected]),
                None
            ),
            None
        );
    }

    #[test]
    fn preserves_optional_turn_summary_in_client_projection() {
        let row = json!({"id": "s", "lastTurnPreview": "answer", "recentUserQueries": ["question"]});
        assert_eq!(redact_session_metadata(row.clone()), Some(row));
        let legacy = json!({"id": "s"});
        assert_eq!(redact_session_metadata(legacy.clone()), Some(legacy));
    }

    #[test]
    fn redacts_provider_env_json() {
        let value = redact_session_metadata(json!({
            "id": "session-1",
            "providerEnvJson": "{\"apiKey\":\"secret\"}"
        }));

        assert_eq!(
            value
                .and_then(|v| v.get("providerEnvJson").cloned())
                .and_then(|v| v.as_str().map(str::to_string))
                .as_deref(),
            Some("[redacted]"),
        );
    }

    #[test]
    fn projects_legacy_message_count_as_turn_count() {
        let value = redact_session_metadata(json!({
            "id": "session-1",
            "stats": {
                "messageCount": 3,
                "totalInputTokens": 10,
                "totalOutputTokens": 2
            }
        }))
        .unwrap();

        assert_eq!(
            value.pointer("/stats/turnCount").and_then(Value::as_u64),
            Some(3)
        );
        assert!(value.pointer("/stats/messageCount").is_none());
    }

    #[test]
    fn filters_prepared_sessions() {
        let value = redact_session_metadata(json!({
            "id": "pending-session",
            "materializationState": "prepared"
        }));

        assert!(value.is_none());
    }

    #[test]
    fn projects_only_valid_user_tags() {
        let value = redact_session_metadata(json!({
            "id": "session-1",
            "userTags": [" Alpha ", "alpha", 42, "Beta"]
        }))
        .unwrap();

        assert_eq!(value.get("userTags"), Some(&json!(["Alpha", "Beta"])));
    }

    #[test]
    fn projection_diff_routes_create_update_move_and_delete_to_affected_workspaces() {
        let previous = projection_snapshot(vec![
            json!({ "id": "updated", "agentDir": "/work/a", "title": "Old" }),
            json!({ "id": "moved", "agentDir": "/work/a", "title": "Move" }),
            json!({ "id": "deleted", "agentDir": "/work/c", "title": "Delete" }),
        ]);
        let current = projection_snapshot(vec![
            json!({ "id": "updated", "agentDir": "/work/a", "title": "New" }),
            json!({ "id": "moved", "agentDir": "/work/b", "title": "Move" }),
            json!({ "id": "created", "agentDir": "/work/d", "title": "Create" }),
        ]);

        assert_eq!(
            changed_agent_dirs(&previous, &current, None),
            Some(vec![
                "/work/a".to_string(),
                "/work/b".to_string(),
                "/work/c".to_string(),
                "/work/d".to_string(),
            ]),
        );
        assert_eq!(changed_agent_dirs(&current, &current, None), None);
        assert_eq!(
            changed_agent_dirs(&SessionProjectionSnapshot::new(), &current, None),
            Some(vec![
                "/work/a".to_string(),
                "/work/b".to_string(),
                "/work/d".to_string(),
            ]),
        );
        assert_eq!(
            changed_agent_dirs_from_baseline(None, &SessionProjectionSnapshot::new(), None),
            Some(Vec::new()),
        );
    }

    #[test]
    fn background_activity_invalidates_the_moved_projects_current_directory() {
        let before = projection_snapshot(vec![json!({
            "id": "primary", "projectId": "agent-workspace", "agentDir": "/work/old",
            "lastTurnPreview": "Previous heartbeat",
        })]);
        let after = projection_snapshot(vec![json!({
            "id": "primary", "projectId": "agent-workspace", "agentDir": "/work/old",
            "lastTurnPreview": "New reply",
        })]);
        let projects = json!([{ "id": "agent-workspace", "path": "/work/current" }]);
        assert_eq!(
            changed_agent_dirs(&before, &after, Some(&projects)),
            Some(vec!["/work/current".to_string(), "/work/old".to_string()]),
        );
    }

    #[test]
    fn projection_path_matching_is_structural_across_apfs_aliases() {
        assert!(is_session_projection_path(Path::new(
            "/System/Volumes/Data/Users/alice/.myagents/sessions.sqlite/index.db-wal"
        )));
        assert!(is_session_projection_path(Path::new(
            "/System/Volumes/Data/Users/alice/.myagents/sessions/session-1.jsonl"
        )));
        assert!(!is_session_projection_path(Path::new(
            "/Users/alice/.myagents/sessions.json.tmp"
        )));
        assert!(!is_session_projection_path(Path::new(
            "/Users/alice/other/session-1.jsonl"
        )));
    }
}
