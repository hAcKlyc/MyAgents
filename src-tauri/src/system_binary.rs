//! Centralized system binary discovery for GUI applications.
//!
//! **All** system binary lookups MUST use `system_binary::find()` instead of
//! raw `which::which()`. Tauri apps launched from Finder/launchd don't inherit
//! shell PATH (no `/opt/homebrew/bin`, `/usr/local/bin`, etc.), so bare
//! `which::which("npm")` fails even when npm is installed.
//!
//! This follows the same "pit of success" pattern as [`crate::local_http`]
//! and [`crate::process_cmd`]: the correct behavior is the default — callers
//! don't need to remember platform-specific PATH augmentation.
//!
//! ## Usage
//!
//! ```rust,ignore
//! use crate::system_binary;
//!
//! if let Some(npm) = system_binary::find("npm") {
//!     let mut cmd = process_cmd::new(&npm);
//!     cmd.arg("install").arg("some-package");
//! }
//! ```

use std::path::PathBuf;

/// Common binary directories that may be missing from the GUI process PATH.
/// macOS: Finder launch inherits only `/usr/bin:/bin:/usr/sbin:/sbin`.
/// These entries are appended (not prepended) to preserve existing PATH priority.
#[cfg(not(target_os = "windows"))]
const EXTRA_SEARCH_DIRS: &[&str] = &[
    "/opt/homebrew/bin", // macOS Apple Silicon homebrew
    "/opt/homebrew/sbin",
    "/usr/local/bin", // macOS Intel homebrew / Linux manual installs
    "/usr/local/sbin",
    "/usr/bin",
    "/bin",
];

/// User-relative directories that require $HOME expansion at runtime.
/// e.g., `~/.local/bin` is where `claude` (Claude Code CLI) is installed globally.
#[cfg(not(target_os = "windows"))]
const USER_RELATIVE_DIRS: &[&str] = &[
    ".local/bin", // Claude Code CLI global install (`claude`)
    ".bun/bin",   // Bun global installs
];

/// Find a system binary by name, searching both the process PATH and common
/// system directories that GUI apps may miss.
///
/// Returns the full path to the binary, or `None` if not found anywhere.
pub fn find(binary_name: &str) -> Option<PathBuf> {
    find_in_path(binary_name, &augmented_path())
}

pub(crate) fn find_in_path(binary_name: &str, search_path: &std::ffi::OsStr) -> Option<PathBuf> {
    which::which_in(binary_name, Some(search_path), ".").ok()
}

/// Build an augmented PATH string that includes common system binary directories.
/// Useful when spawning subprocesses that need the full search path.
pub fn augmented_path() -> std::ffi::OsString {
    let system_path = std::env::var("PATH").unwrap_or_default();
    // mut needed on non-Windows (EXTRA_SEARCH_DIRS / USER_RELATIVE_DIRS push below)
    #[allow(unused_mut)]
    let mut parts: Vec<String> = Vec::new();

    append_app_local_runtime_dirs(&mut parts);

    #[cfg(not(target_os = "windows"))]
    {
        // Static system directories
        for dir in EXTRA_SEARCH_DIRS {
            push_path_part(&mut parts, PathBuf::from(*dir));
        }

        // User-relative directories (expand $HOME)
        if let Some(home) = dirs::home_dir() {
            push_path_part(
                &mut parts,
                home.join(".myagents").join("npm-global").join("bin"),
            );
            push_path_part(&mut parts, home.join(".myagents").join("bin"));
            for rel in USER_RELATIVE_DIRS {
                push_path_part(&mut parts, home.join(rel));
            }
        }
    }

    #[cfg(target_os = "windows")]
    append_windows_runtime_dirs(&mut parts);

    #[cfg(not(target_os = "windows"))]
    let shell_path = shell_environment(false).map(|snapshot| snapshot.path);
    #[cfg(target_os = "windows")]
    let shell_path: Option<String> = None;
    std::env::join_paths(merge_search_paths(
        &system_path,
        shell_path.as_deref(),
        &parts,
        cfg!(windows),
    ))
    .unwrap_or_default()
}

/// Same precedence as Node shell.ts; shared fixtures keep the two entry points
/// aligned without adding another process or environment-discovery protocol.
fn merge_search_paths(
    inherited_path: &str,
    shell_path: Option<&str>,
    fallback_paths: &[String],
    windows: bool,
) -> Vec<String> {
    let separator = if windows { ';' } else { ':' };
    let mut parts: Vec<String> = Vec::new();
    for dir in shell_path
        .unwrap_or_default()
        .split(separator)
        .chain(inherited_path.split(separator))
        .chain(fallback_paths.iter().map(String::as_str))
    {
        if dir.is_empty() {
            continue;
        }
        let exists = parts.iter().any(|p| {
            if windows {
                p.eq_ignore_ascii_case(dir)
            } else {
                p == dir
            }
        });
        if !exists {
            parts.push(dir.to_string());
        }
    }
    parts
}

fn normalize_external_path(path: PathBuf) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let s = path.to_string_lossy();
        if let Some(stripped) = s.strip_prefix("\\\\?\\") {
            return PathBuf::from(stripped);
        }
    }
    path
}

fn push_path_string(parts: &mut Vec<String>, value: String) {
    if value.is_empty() {
        return;
    }
    #[cfg(target_os = "windows")]
    let exists = parts.iter().any(|p| p.eq_ignore_ascii_case(&value));
    #[cfg(not(target_os = "windows"))]
    let exists = parts.iter().any(|p| p == &value);
    if !exists {
        parts.push(value);
    }
}

fn push_path_part(parts: &mut Vec<String>, path: PathBuf) {
    let normalized = normalize_external_path(path);
    push_path_string(parts, normalized.to_string_lossy().to_string());
}

fn append_app_local_runtime_dirs(parts: &mut Vec<String>) {
    let Ok(exe_path) = std::env::current_exe() else {
        return;
    };
    let Some(exe_dir) = exe_path.parent() else {
        return;
    };

    #[cfg(target_os = "macos")]
    {
        if let Some(contents_dir) = exe_dir.parent() {
            push_path_part(
                parts,
                contents_dir.join("Resources").join("nodejs").join("bin"),
            );
        }
        push_path_part(parts, exe_dir.join("nodejs").join("bin"));
    }

    #[cfg(target_os = "windows")]
    {
        push_path_part(parts, exe_dir.join("resources").join("nodejs"));
        push_path_part(parts, exe_dir.join("nodejs"));
    }

    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        push_path_part(parts, exe_dir.join("resources").join("nodejs").join("bin"));
        push_path_part(parts, exe_dir.join("nodejs").join("bin"));
    }
}

#[cfg(target_os = "windows")]
fn push_env_dir(parts: &mut Vec<String>, key: &str, rel: &[&str]) {
    if let Some(value) = std::env::var_os(key) {
        let mut path = PathBuf::from(value);
        for segment in rel {
            path.push(segment);
        }
        push_path_part(parts, path);
    }
}

#[cfg(target_os = "windows")]
fn append_windows_runtime_dirs(parts: &mut Vec<String>) {
    if let Some(home) = dirs::home_dir() {
        push_path_part(parts, home.join(".myagents").join("npm-global"));
        push_path_part(parts, home.join(".myagents").join("bin"));
        push_path_part(parts, home.join(".bun").join("bin"));
        push_path_part(parts, home.join("AppData").join("Roaming").join("npm"));
    }

    push_env_dir(parts, "LOCALAPPDATA", &["MyAgents", "nodejs"]);
    push_env_dir(parts, "LOCALAPPDATA", &["Volta", "bin"]);
    push_env_dir(parts, "LOCALAPPDATA", &["bun", "bin"]);
    push_env_dir(parts, "LOCALAPPDATA", &["Programs", "Git", "cmd"]);
    push_env_dir(parts, "APPDATA", &["npm"]);
    push_env_dir(parts, "PROGRAMFILES", &["nodejs"]);
    push_env_dir(parts, "PROGRAMFILES", &["Git", "cmd"]);
    push_env_dir(parts, "PROGRAMFILES(X86)", &["nodejs"]);
    push_env_dir(parts, "PROGRAMFILES(X86)", &["Git", "cmd"]);

    if let Some(nvm_symlink) = std::env::var_os("NVM_SYMLINK") {
        push_path_part(parts, PathBuf::from(nvm_symlink));
    }
    if let Some(fnm_path) = std::env::var_os("FNM_MULTISHELL_PATH") {
        push_path_part(parts, PathBuf::from(fnm_path));
    }
}

const SIDECAR_SHELL_ENV: &str = "MYAGENTS_SHELL_SNAPSHOT_V1";

#[cfg(unix)]
#[derive(Clone, serde::Serialize)]
struct ShellEnvironment {
    generation: u64,
    path: String,
    proxy: std::collections::BTreeMap<String, String>,
}

// The probe lock serializes shell starts; Sidecar spawn only reads the published snapshot.
#[cfg(unix)]
#[derive(Default)]
struct ShellDiscovery {
    snapshot: std::sync::Mutex<Option<ShellEnvironment>>,
    probe: std::sync::Mutex<()>,
}

#[cfg(unix)]
fn shell_discovery() -> &'static ShellDiscovery {
    static OWNER: std::sync::OnceLock<ShellDiscovery> = std::sync::OnceLock::new();
    OWNER.get_or_init(ShellDiscovery::default)
}

#[cfg(unix)]
fn shell_environment(force: bool) -> Option<ShellEnvironment> {
    let owner = shell_discovery();
    let current = || {
        owner
            .snapshot
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    };
    if !force {
        if let Some(snapshot) = current() {
            return Some(snapshot);
        }
    }
    let _probe = owner.probe.lock().unwrap_or_else(|e| e.into_inner());
    if !force {
        if let Some(snapshot) = current() {
            return Some(snapshot);
        }
    }
    let shell = std::env::var_os("SHELL")
        .filter(|value| std::path::Path::new(value).is_file())
        .unwrap_or_else(|| "/bin/sh".into());
    let mut snapshot = discover_shell(crate::process_cmd::new(shell))?;
    let mut published = owner.snapshot.lock().unwrap_or_else(|e| e.into_inner());
    snapshot.generation = published.as_ref().map_or(1, |prior| prior.generation + 1);
    *published = Some(snapshot.clone());
    Some(snapshot)
}

pub(crate) fn refresh_shell_environment(force: bool) {
    #[cfg(unix)]
    let _ = shell_environment(force);
    #[cfg(not(unix))]
    let _ = force;
}

pub(crate) fn apply_sidecar_shell_environment(cmd: &mut std::process::Command) {
    cmd.env_remove(SIDECAR_SHELL_ENV);
    #[cfg(unix)]
    if let Some(snapshot) = shell_discovery()
        .snapshot
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
    {
        if let Ok(json) = serde_json::to_string(snapshot) {
            cmd.env(SIDECAR_SHELL_ENV, json);
        }
    }
}

#[cfg(unix)]
fn discover_shell(mut cmd: std::process::Command) -> Option<ShellEnvironment> {
    use std::io::Read;
    use std::process::Stdio;
    use std::time::{Duration, Instant};

    let marker = uuid::Uuid::new_v4().simple().to_string();
    // The user's interactive shell sets exported variables; a POSIX child serializes
    // only our nine fields, including empty and multiline values (also works on fish).
    let probe: String =
        serde_json::from_str(include_str!("../../src/shared/terminal-shell-probe.json")).ok()?;
    cmd.args(["-i", "-l", "-c", &format!("{probe} {marker}")])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = crate::process_cmd::spawn_tree(&mut cmd).ok()?;
    let mut stdout = child.stdout.take()?;
    let deadline = Instant::now() + Duration::from_secs(5);
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    std::thread::spawn(move || {
        // Keep only the tail: a verbose interactive rc can exceed the OS pipe buffer.
        // The probe execs last, so its NUL-framed result follows any startup chatter.
        const LIMIT: usize = 1024 * 1024;
        let mut tail = std::collections::VecDeque::new();
        let mut buf = [0; 8192];
        while let Ok(n) = stdout.read(&mut buf) {
            if n == 0 {
                let _ = sender.send(parse_shell_output(tail.make_contiguous(), &marker));
                break;
            }
            tail.drain(..(tail.len() + n).saturating_sub(LIMIT));
            tail.extend(&buf[..n]);
        }
    });
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => {
                if let Ok(snapshot) =
                    receiver.recv_timeout(deadline.saturating_duration_since(Instant::now()))
                {
                    return snapshot;
                }
                break;
            }
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            _ => break,
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    None
}

#[cfg(unix)]
fn parse_shell_output(output: &[u8], marker: &str) -> Option<ShellEnvironment> {
    let mut fields = output.split(|b| *b == 0);
    fields.find(|field| *field == marker.as_bytes())?;
    let path = std::str::from_utf8(fields.next()?)
        .ok()?
        .strip_prefix("PATH=")?
        .to_owned();
    let mut proxy = std::collections::BTreeMap::new();
    for field in fields {
        if field == marker.as_bytes() {
            return Some(ShellEnvironment {
                generation: 0,
                path,
                proxy,
            });
        }
        let (key, value) = std::str::from_utf8(field).ok()?.split_once('=')?;
        if !matches!(
            key,
            "HTTP_PROXY"
                | "HTTPS_PROXY"
                | "ALL_PROXY"
                | "NO_PROXY"
                | "http_proxy"
                | "https_proxy"
                | "all_proxy"
                | "no_proxy"
        ) {
            return None;
        }
        proxy.insert(key.to_owned(), value.to_owned());
    }
    None
}

#[cfg(test)]
mod tests {
    use super::merge_search_paths;

    #[cfg(unix)]
    #[test]
    fn shell_probe_handles_login_noise_and_exported_values() {
        let temp = tempfile::tempdir().unwrap();
        for (binary, flags) in [
            ("/bin/sh", ""),
            ("/bin/bash", "--norc"),
            ("/bin/zsh", "-f"),
            ("/usr/bin/fish", "--no-config"),
            ("/opt/homebrew/bin/fish", "--no-config"),
        ] {
            if !std::path::Path::new(binary).exists() {
                continue;
            }
            // Emulate the startup rc in an isolated home before handing its
            // command to the real shell parser. 200k exceeds a macOS pipe.
            let wrapper = temp.path().join("fixture.sh");
            std::fs::write(
                &wrapper,
                format!(
                    r#"
                test "$1,$2,$3" = "-i,-l,-c" || exit 1
                /usr/bin/head -c 200000 /dev/zero | /usr/bin/tr '\000' x
                exec {binary} {flags} -c "$4"
            "#
                ),
            )
            .unwrap();
            let mut cmd = crate::process_cmd::new("/bin/sh");
            cmd.arg(wrapper)
                .env_clear()
                .env("HOME", temp.path())
                .env("PATH", "/usr/bin:/bin")
                .env("https_proxy", "a b\\c\nd=e")
                .env("NO_PROXY", "");
            let snapshot = super::discover_shell(cmd).expect(binary);
            assert_eq!(snapshot.path, "/usr/bin:/bin");
            assert_eq!(
                snapshot.proxy.get("https_proxy").map(String::as_str),
                Some("a b\\c\nd=e")
            );
            assert_eq!(snapshot.proxy.get("NO_PROXY").map(String::as_str), Some(""));
            assert!(!snapshot.proxy.contains_key("HTTP_PROXY"));
        }
    }

    #[test]
    fn user_path_precedence_matches_sidecar() {
        let fixtures: serde_json::Value = serde_json::from_str(include_str!(
            "../../src/shared/fixtures/runtime-search-path.json"
        ))
        .unwrap();
        for case in fixtures.as_array().unwrap() {
            let windows = case["platform"] == "win32";
            let fallbacks: Vec<String> = case["fallbackPaths"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap().to_string())
                .collect();
            let paths = merge_search_paths(
                case["inheritedPath"].as_str().unwrap(),
                case["shellPath"].as_str(),
                &fallbacks,
                windows,
            );
            assert_eq!(
                paths.join(if windows { ";" } else { ":" }),
                case["expected"].as_str().unwrap(),
                "{}",
                case["name"]
            );
        }
    }
}
