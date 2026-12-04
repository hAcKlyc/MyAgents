use crate::{commands, process_cmd, system_binary};
use semver::Version;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::fs;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::sync::{mpsc, Arc, LazyLock, Mutex, MutexGuard};
use std::time::{Duration, Instant};

const PROBE_TIMEOUT: Duration = Duration::from_secs(10);
const OUTPUT_LIMIT: usize = 16 * 1024;

#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum SystemCli {
    ClaudeCode,
    Antigravity,
    Codex,
}

impl SystemCli {
    const ALL: [Self; 3] = [Self::ClaudeCode, Self::Antigravity, Self::Codex];

    fn runtime(self) -> &'static str {
        match self {
            Self::ClaudeCode => "claude-code",
            Self::Antigravity => "antigravity",
            Self::Codex => "codex",
        }
    }

    fn binary(self) -> &'static str {
        match self {
            Self::ClaudeCode => "claude",
            Self::Antigravity => "agy",
            Self::Codex => "codex",
        }
    }

    fn target(self) -> Option<commands::SystemCliCatalogTarget> {
        if !crate::runtime_distribution_policy::policy().allows_external(self.runtime()) {
            return None;
        }
        commands::system_cli_catalog_target(self.binary())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstallationVersion {
    path: String,
    version: String,
    observation: String,
}

#[derive(Serialize)]
pub(crate) struct UpdateReport {
    #[serde(flatten)]
    outcome: UpdateResult,
    #[serde(skip_serializing_if = "Option::is_none")]
    installation: Option<InstallationVersion>,
}

impl From<UpdateResult> for UpdateReport {
    fn from(outcome: UpdateResult) -> Self {
        Self {
            outcome,
            installation: None,
        }
    }
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "status", content = "detail", rename_all = "kebab-case")]
pub(crate) enum UpdateResult {
    Updated(String),
    Changed(String),
    Latest,
    Unchanged,
    VersionUnavailable,
    TargetChanged,
    Missing,
    InProgress,
    TerminalRequired(TerminalReason),
    Failed(Failure),
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum TerminalReason {
    ClaudeLauncher,
    AntigravityLauncher,
    CodexNpmTarget,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Failure {
    Network,
    Permission,
    Locked,
    Interactive,
    Command,
}

type ChildHandle = Arc<Mutex<process_cmd::ChildTree>>;

#[derive(Default)]
struct RunningUpdates {
    updating: HashSet<SystemCli>,
    children: HashMap<u32, ChildHandle>,
}

static RUNNING: LazyLock<Mutex<RunningUpdates>> =
    LazyLock::new(|| Mutex::new(RunningUpdates::default()));

fn running() -> MutexGuard<'static, RunningUpdates> {
    RUNNING.lock().unwrap_or_else(|error| error.into_inner())
}

// One updater per Runtime also serializes aliases for the same installation.
struct UpdateSlot(SystemCli);

impl UpdateSlot {
    fn claim(cli: SystemCli) -> Option<Self> {
        running().updating.insert(cli).then(|| Self(cli))
    }
}

impl Drop for UpdateSlot {
    fn drop(&mut self) {
        running().updating.remove(&self.0);
    }
}

struct RegisteredChild {
    pid: u32,
    handle: ChildHandle,
}

impl RegisteredChild {
    fn new(child: process_cmd::ChildTree) -> Self {
        let pid = child.id();
        let handle = Arc::new(Mutex::new(child));
        running().children.insert(pid, handle.clone());
        Self { pid, handle }
    }
}

impl Drop for RegisteredChild {
    fn drop(&mut self) {
        // Publish termination before removing the handle from the App's
        // shutdown snapshot. The normal exit barrier can then see either
        // the registered child or its pending termination.
        let result = self
            .handle
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .terminate();
        if let Err(error) = result {
            crate::ulog_warn!("[system-cli-update] could not terminate a CLI child: {error}");
        }
        running().children.remove(&self.pid);
    }
}

// Called after the App exit gate drains child creation permits.
pub(crate) fn shutdown() {
    let children: Vec<_> = running().children.values().cloned().collect();
    for child in children {
        let mut child = child.lock().unwrap_or_else(|error| error.into_inner());
        if let Err(error) = child.terminate() {
            crate::ulog_warn!("[system-cli-update] could not stop a CLI child: {error}");
        }
    }
}

#[tauri::command]
pub(crate) async fn cmd_system_cli_versions() -> HashMap<&'static str, InstallationVersion> {
    let jobs = SystemCli::ALL.map(|cli| {
        tauri::async_runtime::spawn_blocking(move || {
            let target = cli.target()?;
            let scratch = tempfile::tempdir().ok()?;
            let version = observed_version(&target, scratch.path())?;
            Some((cli.runtime(), version))
        })
    });
    let mut versions = HashMap::new();
    for job in jobs {
        if let Ok(Some((runtime, version))) = job.await {
            versions.insert(runtime, version);
        }
    }
    versions
}

#[tauri::command]
pub(crate) async fn cmd_update_system_cli(cli: SystemCli, observation: String) -> UpdateReport {
    tauri::async_runtime::spawn_blocking(move || update(cli, &observation))
        .await
        .unwrap_or_else(|_| UpdateResult::Failed(Failure::Command).into())
}

fn update(cli: SystemCli, observation: &str) -> UpdateReport {
    let Some(_slot) = UpdateSlot::claim(cli) else {
        return UpdateResult::InProgress.into();
    };
    let Some(target) = cli.target() else {
        return UpdateResult::Missing.into();
    };
    let Ok(scratch) = tempfile::tempdir() else {
        return UpdateResult::Failed(Failure::Command).into();
    };
    let executable = Path::new(&target.executable);
    let path = OsStr::new(&target.search_path);
    let Some(before) = observed_version(&target, scratch.path()) else {
        return UpdateResult::TargetChanged.into();
    };
    if before.observation != observation {
        return UpdateResult::TargetChanged.into();
    }

    if let Err(reason) = check_installation(cli, executable, path, scratch.path()) {
        return UpdateResult::TerminalRequired(reason).into();
    }
    // Preflight can run a package manager probe. Revalidate the target before
    // handing it any write authority.
    if installation_identity(&target)
        .map(|identity| observation_key(identity, &before.version))
        .as_deref()
        != Some(observation)
    {
        return UpdateResult::TargetChanged.into();
    }

    let output = run(executable, &["update"], path, scratch.path(), None);
    let after = observed_version(&target, scratch.path());
    commands::invalidate_runtime_detection(cli == SystemCli::Codex);
    let outcome = match output {
        _ if !executable.is_file() => UpdateResult::Missing,
        Err(_) => UpdateResult::Failed(Failure::Command),
        Ok(output) if !output.status.success() => UpdateResult::Failed(command_failure(&output)),
        Ok(output) => {
            let before = Version::parse(&before.version).ok();
            let current = after
                .as_ref()
                .and_then(|value| Version::parse(&value.version).ok());
            match (before, current) {
                (Some(before), Some(current)) => {
                    update_outcome(cli, &before, &current, &output.stdout)
                }
                _ => UpdateResult::VersionUnavailable,
            }
        }
    };
    UpdateReport {
        outcome,
        installation: after,
    }
}

fn observed_version(
    target: &commands::SystemCliCatalogTarget,
    cwd: &Path,
) -> Option<InstallationVersion> {
    let identity = installation_identity(target)?;
    let version = read_version(
        Path::new(&target.executable),
        OsStr::new(&target.search_path),
        cwd,
    )?;
    if installation_identity(target) != Some(identity) {
        return None;
    }
    let version = version.to_string();
    Some(InstallationVersion {
        path: target.executable.clone(),
        observation: observation_key(identity, &version),
        version,
    })
}

fn installation_identity(target: &commands::SystemCliCatalogTarget) -> Option<u64> {
    let resolved = fs::canonicalize(&target.executable).ok()?;
    let file = fs::metadata(&resolved).ok()?;
    let mut hash = DefaultHasher::new();
    (&target.executable, &target.search_path, resolved).hash(&mut hash);
    (file.len(), file.modified().ok(), file.created().ok()).hash(&mut hash);
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        (file.dev(), file.ino(), file.ctime(), file.ctime_nsec()).hash(&mut hash);
    }
    Some(hash.finish())
}

fn observation_key(identity: u64, version: &str) -> String {
    let mut hash = DefaultHasher::new();
    (identity, version).hash(&mut hash);
    format!("{:016x}", hash.finish())
}

fn read_version(executable: &Path, path: &OsStr, cwd: &Path) -> Option<Version> {
    let output = run(executable, &["--version"], path, cwd, Some(PROBE_TIMEOUT)).ok()?;
    if !output.status.success() {
        return None;
    }
    output
        .stdout
        .lines()
        .chain(output.stderr.lines())
        .find_map(parse_version)
}

fn parse_version(line: &str) -> Option<Version> {
    let value = line.trim();
    let value = value.strip_prefix("codex-cli ").unwrap_or(value);
    let value = value.strip_suffix(" (Claude Code)").unwrap_or(value);
    Version::parse(value.strip_prefix('v').unwrap_or(value)).ok()
}

fn update_outcome(cli: SystemCli, before: &Version, after: &Version, stdout: &str) -> UpdateResult {
    if after.cmp_precedence(before).is_gt() {
        return UpdateResult::Updated(after.to_string());
    }
    if after != before {
        return UpdateResult::Changed(after.to_string());
    }
    let latest = stdout.lines().any(|line| match cli {
        SystemCli::ClaudeCode => {
            line.trim()
                .strip_prefix("Claude Code is up to date (")
                .and_then(|line| line.strip_suffix(')'))
                .and_then(parse_version)
                .as_ref()
                == Some(after)
        }
        SystemCli::Antigravity => matches!(
            line.trim(),
            "You are already on the latest version." | "✓ You are already on the latest version."
        ),
        SystemCli::Codex => false,
    });
    if latest {
        UpdateResult::Latest
    } else {
        UpdateResult::Unchanged
    }
}

fn check_installation(
    cli: SystemCli,
    executable: &Path,
    path: &OsStr,
    cwd: &Path,
) -> Result<(), TerminalReason> {
    match cli {
        SystemCli::ClaudeCode
            if dirs::home_dir().is_some_and(|home| {
                let data = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from);
                claude_installer_owns(executable, &home, data.as_deref())
            }) =>
        {
            Ok(())
        }
        SystemCli::ClaudeCode => Err(TerminalReason::ClaudeLauncher),
        SystemCli::Antigravity if native_executable(executable) => Ok(()),
        SystemCli::Antigravity => Err(TerminalReason::AntigravityLauncher),
        SystemCli::Codex if npm_owns_codex(executable, path, cwd) => Ok(()),
        SystemCli::Codex => Err(TerminalReason::CodexNpmTarget),
    }
}

fn canonical_parent(path: &Path) -> Option<PathBuf> {
    Some(
        fs::canonicalize(path.parent()?)
            .ok()?
            .join(path.file_name()?),
    )
}

fn same_launcher_entry(entry: &Path, launcher: &Path) -> bool {
    if entry == launcher {
        return true;
    }
    #[cfg(windows)]
    {
        // which preserves PATHEXT's spelling. Accept a differently cased
        // lookup for the same regular entry, without accepting a link.
        crate::commands::path_starts_with_identity(entry, launcher)
            && crate::commands::path_starts_with_identity(launcher, entry)
            && fs::symlink_metadata(entry).is_ok_and(|metadata| metadata.is_file())
            && fs::canonicalize(entry)
                .ok()
                .zip(fs::canonicalize(launcher).ok())
                .is_some_and(|(entry, launcher)| entry == launcher)
    }
    #[cfg(not(windows))]
    false
}

fn claude_installer_owns(selected: &Path, home: &Path, _data_home: Option<&Path>) -> bool {
    let launcher_name = if cfg!(windows) {
        "claude.exe"
    } else {
        "claude"
    };
    let Some(launcher) = canonical_parent(&home.join(".local/bin").join(launcher_name)) else {
        return false;
    };
    #[cfg(not(windows))]
    {
        let data_home = _data_home
            .filter(|dir| dir.is_absolute())
            .map(Path::to_path_buf)
            .unwrap_or_else(|| home.join(".local/share"));
        let versions = data_home.join("claude/versions");
        let Some(launcher_parent) = launcher.parent() else {
            return false;
        };
        let Ok(link) = fs::read_link(&launcher) else {
            return false;
        };
        let destination = launcher_parent.join(link);
        let Some(direct) = canonical_parent(&destination) else {
            return false;
        };
        let normalized = commands::normalize_lexical_security_path(destination);
        let normalized_versions = commands::normalize_lexical_security_path(versions.clone());
        let physical_versions = fs::canonicalize(versions).ok();
        if direct.parent() != physical_versions.as_deref()
            || (normalized.parent() != Some(normalized_versions.as_path())
                && normalized.parent() != physical_versions.as_deref())
            || !fs::symlink_metadata(&direct).is_ok_and(|metadata| metadata.is_file())
            || direct
                .file_name()
                .and_then(OsStr::to_str)
                .and_then(parse_version)
                .is_none()
        {
            return false;
        }
    }
    #[cfg(windows)]
    if !fs::symlink_metadata(&launcher).is_ok_and(|metadata| metadata.is_file()) {
        return false;
    }
    if !native_executable(&launcher) {
        return false;
    }
    // Canonicalizing just the selected leaf would also accept a link pinned
    // directly to a version file, which the updater would never replace.
    launches_through(selected, &launcher)
}

fn launches_through(selected: &Path, launcher: &Path) -> bool {
    let mut current = selected.to_path_buf();
    for _ in 0..40 {
        let Some(entry) = canonical_parent(&current) else {
            return false;
        };
        if same_launcher_entry(&entry, launcher) {
            return true;
        }
        let Ok(link) = fs::read_link(&entry) else {
            return false;
        };
        let Some(parent) = entry.parent() else {
            return false;
        };
        current = parent.join(link);
    }
    false
}

fn native_executable(path: &Path) -> bool {
    let mut magic = [0; 4];
    if fs::File::open(path)
        .and_then(|mut file| file.read_exact(&mut magic))
        .is_err()
    {
        return false;
    }
    match std::env::consts::OS {
        "windows" => magic.starts_with(b"MZ"),
        "macos" => matches!(
            u32::from_be_bytes(magic),
            0xfeed_face | 0xfeed_facf | 0xcefa_edfe | 0xcffa_edfe | 0xcafe_babe | 0xcafe_babf
        ),
        _ => magic == *b"\x7fELF",
    }
}

fn npm_owns_codex(selected: &Path, path: &OsStr, cwd: &Path) -> bool {
    // The vendor wrapper can choose Bun from inherited package environment.
    if ["npm_config_user_agent", "npm_execpath"]
        .iter()
        .any(|key| std::env::var(key).is_ok_and(|value| value.contains("bun")))
    {
        return false;
    }
    let Some(npm) = system_binary::find_in_path("npm", path) else {
        return false;
    };
    let npm_cwd = codex_npm_cwd(cwd);
    let Ok(output) = run(&npm, &["root", "-g"], path, npm_cwd, Some(PROBE_TIMEOUT)) else {
        return false;
    };
    let npm_root = Path::new(output.stdout.trim());
    output.status.success() && npm_root.is_absolute() && npm_root_matches(selected, npm_root)
}

// codex update deliberately runs the Unix package manager from /. npm
// resolves relative prefix and config paths from its working directory.
fn codex_npm_cwd(scratch: &Path) -> &Path {
    if cfg!(windows) {
        scratch
    } else {
        Path::new("/")
    }
}

fn npm_root_matches(selected: &Path, root: &Path) -> bool {
    let package = root.join("@openai").join("codex");
    let script = package.join("bin/codex.js");
    // npm's global package is a real directory. Linked and alternate-manager
    // layouts can delegate to an updater with a different global root.
    if !fs::symlink_metadata(&package).is_ok_and(|metadata| metadata.is_dir())
        || root.join(".modules.yaml").exists()
        || !script.is_file()
    {
        return false;
    }
    let (Ok(script), Ok(package)) = (fs::canonicalize(script), fs::canonicalize(package)) else {
        return false;
    };
    if script != package.join("bin/codex.js")
        || script
            .components()
            .any(|part| matches!(part.as_os_str().to_str(), Some(".bun" | ".pnpm" | ".vp")))
        || package.ancestors().any(|dir| {
            dir.file_name() == Some(OsStr::new("packages"))
                && dir.join("@openai/codex.json").is_file()
        })
    {
        return false;
    }
    #[cfg(windows)]
    {
        let Some(shim) = root
            .parent()
            .and_then(|prefix| canonical_parent(&prefix.join("codex.cmd")))
        else {
            return false;
        };
        canonical_parent(selected).is_some_and(|entry| same_launcher_entry(&entry, &shim))
            && fs::symlink_metadata(&shim).is_ok_and(|metadata| metadata.is_file())
            && fs::File::open(&shim).ok().is_some_and(|file| {
                let mut text = String::new();
                file.take(8192).read_to_string(&mut text).is_ok() && is_npm_codex_cmd_shim(&text)
            })
    }
    #[cfg(not(windows))]
    {
        // An alias that bypasses npm's bin symlink remains pinned when npm
        // replaces the package. Follow the actual launcher links.
        let Some(prefix) = root.parent().and_then(Path::parent) else {
            return false;
        };
        let Some(launcher) = canonical_parent(&prefix.join("bin/codex")) else {
            return false;
        };
        if fs::canonicalize(&launcher).ok().as_ref() != Some(&script) {
            return false;
        }
        launches_through(selected, &launcher)
    }
}

// npm cmd-shim resolves the package relative to %~dp0. Accept its known
// generated template, so a custom wrapper or a link into another prefix
// cannot redirect the actual program while passing the root check.
#[cfg(any(windows, test))]
fn is_npm_codex_cmd_shim(text: &str) -> bool {
    const HEAD: &str = r#"@echo off
goto start
:find_dp0
set dp0=%~dp0
exit /b
:start
setlocal
call :find_dp0
if exist "%dp0%\node.exe" (
  set "_prog=%dp0%\node.exe"
) else (
  set "_prog=node""#;
    const PATHEXT: &str = "set pathext=%pathext:;.js;=;%";
    const SETUP: &str = "endlocal & goto #_undefined_# 2>nul || title %comspec% &";
    const LAUNCH: &str = r#""%_prog%" "%dp0%\node_modules\@openai\codex\bin\codex.js" %*"#;

    let lowercase = text.to_ascii_lowercase();
    let mut actual = lowercase
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty());
    if !HEAD
        .lines()
        .all(|expected| actual.next() == Some(expected.trim()))
    {
        return false;
    }
    let closing = actual.next();
    // cmd-shim 8 sets PATHEXT inside ELSE. Version 9 appends it after SETUP.
    let scoped_pathext = closing == Some(PATHEXT);
    if (if scoped_pathext {
        actual.next()
    } else {
        closing
    }) != Some(")")
    {
        return false;
    }
    let command = actual.next().unwrap_or_default();
    let expected = SETUP
        .split_ascii_whitespace()
        .chain(
            (!scoped_pathext)
                .then_some(PATHEXT)
                .into_iter()
                .flat_map(str::split_ascii_whitespace),
        )
        .chain((!scoped_pathext).then_some("&"))
        .chain(LAUNCH.split_ascii_whitespace());
    command.split_ascii_whitespace().eq(expected) && actual.next().is_none()
}

struct CommandOutput {
    status: ExitStatus,
    stdout: String,
    stderr: String,
}

fn command_failure(output: &CommandOutput) -> Failure {
    let detail = format!("{}\n{}", output.stderr, output.stdout).to_ascii_lowercase();
    if [
        "enotfound",
        "eai_again",
        "econn",
        "failed to fetch",
        "no such host",
        "network",
        "timed out",
        "certificate",
    ]
    .iter()
    .any(|marker| detail.contains(marker))
    {
        Failure::Network
    } else if [
        "permission denied",
        "not permitted",
        "access is denied",
        "eacces",
        "eperm",
    ]
    .iter()
    .any(|marker| detail.contains(marker))
    {
        Failure::Permission
    } else if [
        "update.lock",
        "lock is held",
        "currently updating",
        "already active",
        "in use",
        "ebusy",
        "sharing violation",
    ]
    .iter()
    .any(|marker| detail.contains(marker))
    {
        Failure::Locked
    } else if ["interactive", "terminal", "sudo", "manually"]
        .iter()
        .any(|marker| detail.contains(marker))
    {
        Failure::Interactive
    } else {
        Failure::Command
    }
}

fn capture(mut pipe: impl Read + Send + 'static) -> mpsc::Receiver<String> {
    let (sender, receiver) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let mut tail = Vec::new();
        let mut chunk = [0; 4096];
        while let Ok(read) = pipe.read(&mut chunk) {
            if read == 0 {
                break;
            }
            let excess = (tail.len() + read).saturating_sub(OUTPUT_LIMIT);
            tail.drain(..excess);
            tail.extend_from_slice(&chunk[..read]);
        }
        let _ = sender.send(String::from_utf8_lossy(&tail).into_owned());
    });
    receiver
}

fn run(
    executable: &Path,
    args: &[&str],
    path: &OsStr,
    cwd: &Path,
    timeout: Option<Duration>,
) -> io::Result<CommandOutput> {
    let mut command = process_cmd::new(executable);
    command
        .args(args)
        .env("PATH", path)
        .env("NO_COLOR", "1")
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if args == ["--version"] {
        command
            .env("DISABLE_AUTOUPDATER", "1")
            .env("AGY_CLI_DISABLE_AUTO_UPDATE", "true");
    }
    crate::proxy_config::apply_to_subprocess(&mut command);

    let permit = crate::sidecar::begin_lifecycle_spawn_permit().map_err(io::Error::other)?;
    let mut child = process_cmd::spawn_tree(&mut command)?;
    let stdout = capture(child.stdout.take().expect("stdout is piped"));
    let stderr = capture(child.stderr.take().expect("stderr is piped"));
    let child = RegisteredChild::new(child);
    drop(permit);

    let deadline = timeout.map(|timeout| Instant::now() + timeout);
    let status = loop {
        let mut handle = child
            .handle
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if let Some(status) = handle.try_wait()? {
            if handle.has_exited()? {
                break status;
            }
        }
        if deadline.is_some_and(|limit| Instant::now() >= limit) {
            handle.kill_and_wait()?;
            return Err(io::Error::from(io::ErrorKind::TimedOut));
        }
        drop(handle);
        std::thread::sleep(Duration::from_millis(25));
    };
    let receive = |stream: mpsc::Receiver<String>| {
        if let Some(limit) = deadline {
            stream
                .recv_timeout(limit.saturating_duration_since(Instant::now()))
                .ok()
        } else {
            stream.recv().ok()
        }
        .ok_or_else(|| io::Error::from(io::ErrorKind::UnexpectedEof))
    };
    Ok(CommandOutput {
        status,
        stdout: receive(stdout)?,
        stderr: receive(stderr)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_vendor_version_formats_and_compares_semver() {
        for (raw, version) in [
            ("2.1.336 (Claude Code)", "2.1.336"),
            ("1.5.24", "1.5.24"),
            ("codex-cli 0.174.0-alpha.2", "0.174.0-alpha.2"),
        ] {
            assert_eq!(parse_version(raw).unwrap().to_string(), version);
        }
        assert!(parse_version("error: could not start cli 1.5.24").is_none());
        let prerelease = Version::parse("0.174.0-alpha.2").unwrap();
        let release = Version::parse("0.174.0").unwrap();
        assert_eq!(
            update_outcome(SystemCli::Codex, &prerelease, &release, ""),
            UpdateResult::Updated("0.174.0".into())
        );
        assert_eq!(
            update_outcome(SystemCli::Codex, &release, &prerelease, ""),
            UpdateResult::Changed("0.174.0-alpha.2".into())
        );
    }

    #[test]
    fn latest_requires_the_vendors_exact_confirmation() {
        let claude = Version::parse("2.1.336").unwrap();
        let agy = Version::parse("1.5.24").unwrap();
        let codex = Version::parse("0.174.0").unwrap();
        for (cli, version, stdout, expected) in [
            (
                SystemCli::ClaudeCode,
                &claude,
                "Claude Code is up to date (2.1.336)",
                UpdateResult::Latest,
            ),
            (
                SystemCli::ClaudeCode,
                &claude,
                "Claude Code is up to date (2.1.310)",
                UpdateResult::Unchanged,
            ),
            (
                SystemCli::ClaudeCode,
                &claude,
                "Claude is up to date!",
                UpdateResult::Unchanged,
            ),
            (
                SystemCli::Antigravity,
                &agy,
                "✓ You are already on the latest version.",
                UpdateResult::Latest,
            ),
            (
                SystemCli::Antigravity,
                &agy,
                "✓ Update successful! Please restart agy.",
                UpdateResult::Unchanged,
            ),
            (
                SystemCli::Codex,
                &codex,
                "changed 2 packages in 1s\n🎉 Update ran successfully! Please restart Codex.",
                UpdateResult::Unchanged,
            ),
        ] {
            assert_eq!(update_outcome(cli, version, version, stdout), expected);
        }
    }

    #[test]
    fn rejects_concurrent_updates_until_the_owner_finishes() {
        let slot = UpdateSlot::claim(SystemCli::Antigravity).unwrap();
        assert!(UpdateSlot::claim(SystemCli::Antigravity).is_none());
        drop(slot);
        assert!(UpdateSlot::claim(SystemCli::Antigravity).is_some());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_pinned_claude_and_detects_launcher_replacement() {
        use std::os::unix::fs::symlink;
        let scratch = tempfile::tempdir().unwrap();
        let home = scratch.path();
        let versions = home.join(".local/share/claude/versions");
        let launcher = home.join(".local/bin/claude");
        fs::create_dir_all(&versions).unwrap();
        fs::create_dir_all(launcher.parent().unwrap()).unwrap();
        let version = versions.join("2.1.310");
        let newer = versions.join("2.1.336");
        let magic = if cfg!(target_os = "macos") {
            b"\xcf\xfa\xed\xfe"
        } else {
            b"\x7fELF"
        };
        fs::write(&version, magic).unwrap();
        fs::write(&newer, magic).unwrap();
        symlink(&version, &launcher).unwrap();
        let alias = home.join("claude-alias");
        let pinned = home.join("claude-pinned");
        symlink(&launcher, &alias).unwrap();
        symlink(&version, &pinned).unwrap();
        assert!(claude_installer_owns(&launcher, home, None));
        assert!(claude_installer_owns(&alias, home, None));
        assert!(!claude_installer_owns(&pinned, home, None));
        assert!(!native_executable(&home.join("absent")));

        let target = commands::SystemCliCatalogTarget {
            executable: alias.to_string_lossy().into_owned(),
            search_path: "/usr/bin".into(),
            revision: "model-catalog".into(),
        };
        let original = installation_identity(&target);
        fs::remove_file(&launcher).unwrap();
        symlink(&newer, launcher).unwrap();
        assert_ne!(original, installation_identity(&target));
    }

    #[cfg(unix)]
    #[test]
    fn claude_checks_the_managed_direct_link_and_honors_xdg() {
        use std::os::unix::fs::symlink;
        let scratch = tempfile::tempdir().unwrap();
        let home = scratch.path();
        let data = home.join("xdg-data");
        let versions = data.join("claude/versions");
        let launcher = home.join(".local/bin/claude");
        fs::create_dir_all(&versions).unwrap();
        fs::create_dir_all(launcher.parent().unwrap()).unwrap();
        let binary = versions.join("2.1.310");
        let magic = if cfg!(target_os = "macos") {
            b"\xcf\xfa\xed\xfe"
        } else {
            b"\x7fELF"
        };
        fs::write(&binary, magic).unwrap();
        symlink(&binary, &launcher).unwrap();
        assert!(claude_installer_owns(&launcher, home, Some(&data)));
        assert!(!claude_installer_owns(&launcher, home, None));
        let intermediate = home.join("2.1.310");
        symlink(&binary, &intermediate).unwrap();
        fs::remove_file(&launcher).unwrap();
        symlink(intermediate, &launcher).unwrap();
        assert!(!claude_installer_owns(&launcher, home, Some(&data)));
    }

    #[test]
    fn recognizes_an_npm_generated_batch_file_without_accepting_custom_commands() {
        let generated = r#"@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\node_modules\@openai\codex\bin\codex.js" %*
"#;
        assert!(is_npm_codex_cmd_shim(&generated.replace('\n', "\r\n")));
        let newer = generated
            .replace("  SET PATHEXT=%PATHEXT:;.JS;=;%\n", "")
            .replace(
                r#"& "%_prog%""#,
                r#"& set PATHEXT=%PATHEXT:;.JS;=;% & "%_prog%""#,
            );
        assert!(is_npm_codex_cmd_shim(&newer));
        let custom = format!("echo custom\n{generated}");
        assert!(!is_npm_codex_cmd_shim(&custom));
        assert!(!is_npm_codex_cmd_shim(
            &generated.replace("codex.js", "another.js")
        ));
    }

    #[cfg(unix)]
    #[test]
    fn update_waits_for_descendant_that_closed_both_pipes() {
        let scratch = tempfile::tempdir().unwrap();
        let output = run(
            Path::new("/bin/sh"),
            &[
                "-c",
                "(sleep .15; printf completed > update.done) </dev/null >/dev/null 2>&1 &",
            ],
            OsStr::new("/usr/bin:/bin"),
            scratch.path(),
            None,
        )
        .unwrap();
        assert!(output.status.success());
        assert_eq!(
            fs::read_to_string(scratch.path().join("update.done")).unwrap(),
            "completed"
        );
    }

    #[cfg(unix)]
    #[test]
    fn timed_out_probe_reaps_descendants_even_after_its_root_exits() {
        let scratch = tempfile::tempdir().unwrap();
        let result = run(
            Path::new("/bin/sh"),
            &["-c", r#"sleep 60 & printf '%s' "$!" > descendant.pid"#],
            OsStr::new("/usr/bin:/bin"),
            scratch.path(),
            Some(Duration::from_millis(300)),
        );
        assert!(result.is_err());
        let pid = fs::read_to_string(scratch.path().join("descendant.pid"))
            .unwrap()
            .parse::<u32>()
            .unwrap();
        process_cmd::settle_pending_tree_terminations();
        assert!(crate::process_cleanup::find_live_processes_by_pid(&[pid]).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn probes_npm_from_the_same_directory_as_codex_update() {
        let scratch = tempfile::tempdir().unwrap();
        let output = run(
            Path::new("/bin/pwd"),
            &[],
            OsStr::new("/usr/bin:/bin"),
            codex_npm_cwd(scratch.path()),
            Some(PROBE_TIMEOUT),
        )
        .unwrap();
        assert_eq!(output.stdout.trim(), "/");
    }

    #[cfg(unix)]
    #[test]
    fn checks_the_effective_npm_root_and_launcher_chain() {
        use std::os::unix::fs::symlink;
        let scratch = tempfile::tempdir().unwrap();
        let first = scratch.path().join("first");
        let second = scratch.path().join("second");
        for prefix in [&first, &second] {
            let script = prefix.join("lib/node_modules/@openai/codex/bin/codex.js");
            fs::create_dir_all(script.parent().unwrap()).unwrap();
            fs::write(&script, "").unwrap();
            fs::create_dir_all(prefix.join("bin")).unwrap();
            symlink(&script, prefix.join("bin/codex")).unwrap();
        }

        let npm_root = first.join("lib/node_modules");
        let selected = first.join("bin/codex");
        let alias = scratch.path().join("codex");
        symlink(&selected, &alias).unwrap();
        assert!(npm_root_matches(&selected, &npm_root));
        assert!(npm_root_matches(&alias, &npm_root));
        assert!(!npm_root_matches(
            &selected,
            &second.join("lib/node_modules")
        ));
        let script = npm_root.join("@openai/codex/bin/codex.js");
        fs::remove_file(&script).unwrap();
        symlink(
            second.join("lib/node_modules/@openai/codex/bin/codex.js"),
            &script,
        )
        .unwrap();
        assert!(!npm_root_matches(&selected, &npm_root));
        fs::remove_file(&script).unwrap();
        fs::write(&script, "").unwrap();
        fs::write(npm_root.join(".modules.yaml"), "").unwrap();
        assert!(!npm_root_matches(&selected, &npm_root));
    }

    #[cfg(unix)]
    #[test]
    fn drains_both_pipes_while_reading_a_cli_version() {
        let scratch = tempfile::tempdir().unwrap();
        let output = run(
            Path::new("/bin/sh"),
            &[
                "-c",
                "dd if=/dev/zero bs=4096 count=64 1>&2 2>/dev/null; printf 'codex-cli 0.174.0\\n'",
            ],
            OsStr::new("/usr/bin:/bin"),
            scratch.path(),
            Some(PROBE_TIMEOUT),
        )
        .unwrap();
        assert!(output.status.success());
        assert_eq!(output.stderr.len(), OUTPUT_LIMIT);
        assert_eq!(parse_version(&output.stdout), Some(Version::new(0, 174, 0)));
    }
}
