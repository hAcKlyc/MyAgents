//! One supervisor owns one ChildTree from birth through verified settlement.
//! The Session receives only its assignment token. The control token travels
//! on the inherited pipe and authenticated loopback requests, never argv/env.
use super::*;
use crate::process_cmd::ChildTree;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::mpsc;
use std::thread;
use tauri::Manager;

#[derive(Clone)]
pub(super) struct Launch {
    pub node: PathBuf,
    pub script: PathBuf,
    pub resource: crate::browser_resource::BrowserResourceResolution,
    pub management_port: u16,
    #[cfg(test)]
    pub scratch: Option<PathBuf>,
}

impl Launch {
    pub(super) fn resolve() -> Result<Self> {
        let resource = crate::browser_resource::resolve_browser_resource().map_err(|status| {
            match status.state.as_str() {
                "never_installed" => "BROWSER_RESOURCE_NOT_INSTALLED",
                "unsupported" => "BROWSER_RESOURCE_UNSUPPORTED",
                _ => "BROWSER_RESOURCE_NOT_READY",
            }
        })?;
        let app = crate::logger::get_app_handle().ok_or(GONE)?;
        let root = if tauri::is_dev() {
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources")
        } else {
            app.path().resource_dir().map_err(|_| GONE)?
        };
        let script = crate::sidecar::normalize_external_path(root.join("browser-worker.mjs"));
        // Do not let Node walk up to an unpatched repository installation.
        // That runtime would detach Chromium from the owned process group.
        if !script.is_file()
            || ["playwright", "playwright-core", "@playwright/mcp"]
                .iter()
                .any(|name| {
                    !root
                        .join("node_modules")
                        .join(name)
                        .join("package.json")
                        .is_file()
                })
        {
            return Err("BROWSER_WORKER_NOT_INSTALLED");
        }
        let node = crate::sidecar::normalize_external_path(
            crate::sidecar::spawn::node_path_in_resources(&root),
        );
        if !node.is_file() {
            return Err("BROWSER_NODE_UNAVAILABLE");
        }
        Ok(Self {
            node,
            script,
            resource,
            management_port: crate::management_api::get_management_port(),
            #[cfg(test)]
            scratch: None,
        })
    }

    fn spawn(&self) -> Result<ChildTree> {
        let mut cmd = crate::process_cmd::new(&self.node);
        cmd.arg(&self.script)
            .current_dir(self.script.parent().ok_or(GONE)?)
            .env_clear()
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        // Browser display, platform runtime, TLS and locale only. Never
        // propagate API keys, Node loader options or management credentials.
        for key in [
            "HOME",
            "USERPROFILE",
            "APPDATA",
            "LOCALAPPDATA",
            "SYSTEMROOT",
            "WINDIR",
            "PROGRAMDATA",
            "COMSPEC",
            "PATH",
            "TEMP",
            "TMP",
            "TMPDIR",
            "LANG",
            "LC_ALL",
            "LC_CTYPE",
            "TZ",
            "DISPLAY",
            "WAYLAND_DISPLAY",
            "XAUTHORITY",
            "XDG_RUNTIME_DIR",
            "XDG_SESSION_TYPE",
            "DBUS_SESSION_BUS_ADDRESS",
            "SSL_CERT_FILE",
            "SSL_CERT_DIR",
            "NODE_EXTRA_CA_CERTS",
        ] {
            if let Some(value) = std::env::var_os(key) {
                cmd.env(key, value);
            }
        }
        #[cfg(test)]
        if let Some(dir) = self.scratch.as_ref() {
            for key in [
                "HOME",
                "USERPROFILE",
                "TMPDIR",
                "TMP",
                "TEMP",
                "APPDATA",
                "LOCALAPPDATA",
            ] {
                cmd.env(key, dir);
            }
        }
        crate::process_cmd::spawn_tree(&mut cmd).map_err(|_| GONE)
    }
}

#[derive(Clone)]
pub(super) struct Endpoint {
    pub port: u16,
    pub token: String,
    client: reqwest::blocking::Client,
}

impl Endpoint {
    fn request(&self, path: &str, body: Option<Value>, timeout: Duration) -> Result<()> {
        let url = format!("http://127.0.0.1:{}/{path}", self.port);
        let request = match body {
            Some(body) => self.client.post(url).json(&body),
            None => self.client.get(url),
        };
        let response = request
            .bearer_auth(&self.token)
            .timeout(timeout)
            .send()
            .and_then(|r| r.error_for_status())
            .map_err(|_| GONE)?;
        let reply: Value = serde_json::from_reader(response.take(16 * 1024)).map_err(|_| GONE)?;
        if reply["ok"] == true {
            Ok(())
        } else {
            Err(GONE)
        }
    }

    pub(super) fn post(&self, path: &str, body: Value, timeout: Duration) -> Result<()> {
        self.request(path, Some(body), timeout)
    }

    fn healthy(&self) -> bool {
        self.request("health", None, Duration::from_millis(900))
            .is_ok()
    }
}

pub(super) fn start(
    pool: Arc<Pool>,
    worker_id: String,
    launch: Launch,
    headless: bool,
) -> Result<()> {
    let manager = pool.clone();
    let instance = worker_id.clone();
    thread::Builder::new()
        .name("browser-supervisor".into())
        .spawn(move || {
            let result = supervise(&manager, &instance, launch, headless);
            if result.is_err() {
                crate::ulog_warn!(
                    "[browser-worker] instance={} phase=exited status=unavailable",
                    instance
                );
            }
            manager.group_done(&instance, result.is_err());
        })
        .map_err(|_| {
            pool.group_done(&worker_id, true);
            GONE
        })?;
    Ok(())
}

fn supervise(pool: &Arc<Pool>, worker_id: &str, launch: Launch, headless: bool) -> Result<()> {
    let _runtime = crate::browser_resource::pin_runtime().ok_or(GONE)?;
    #[cfg(not(test))]
    if !crate::browser_resource::resolve_browser_resource().is_ok_and(|resource| {
        resource.revision == launch.resource.revision
            && resource.executable_path == launch.resource.executable_path
    }) {
        return Err("BROWSER_RESOURCE_NOT_READY");
    }
    let permit = crate::sidecar::begin_lifecycle_spawn_permit().map_err(|_| GONE)?;
    if !running(pool, worker_id) {
        return Ok(());
    }
    let mut child = launch.spawn()?;
    #[cfg(test)]
    if let Some(group) = pool.lock().groups.get_mut(worker_id) {
        group.pid = Some(child.id());
    }
    // The supervisor is registered by reservation and owns the exact tree.
    // Shutdown can now signal it, even if Node has not sent a single byte.
    drop(permit);
    let result = serve(pool, worker_id, &launch, headless, &mut child);
    if let Some(group) = pool.lock().groups.get_mut(worker_id) {
        group.phase = Phase::Stopping;
    }
    pool.changed.notify_all();
    drop(child.stdin.take());
    // Never free reservations while a detached renderer could still be
    // operating. A failed settlement blocks replacement and verified update.
    if child.kill_and_wait().is_err() {
        crate::ulog_error!(
            "[browser-worker] instance={} phase=settlement status=unconfirmed",
            worker_id
        );
        while !child.has_exited().unwrap_or(false) {
            thread::sleep(Duration::from_secs(1));
        }
    }
    result
}

fn running(pool: &Pool, worker_id: &str) -> bool {
    pool.lock()
        .groups
        .get(worker_id)
        .is_some_and(|g| g.phase != Phase::Stopping)
}

fn serve(
    pool: &Arc<Pool>,
    worker_id: &str,
    launch: &Launch,
    headless: bool,
    child: &mut ChildTree,
) -> Result<()> {
    let token = id();
    let config = json!({
        "workerId": worker_id, "token": token, "headless": headless,
        "executablePath": launch.resource.executable_path,
        "managedProcessGroup": cfg!(unix),
        "managementPort": launch.management_port,
    });
    let mut stdin = child.stdin.take().ok_or(GONE)?;
    let stdout = child.stdout.take().ok_or(GONE)?;
    let (tx, rx) = mpsc::sync_channel(1);
    // Both pipe operations run off the supervisor so even a frozen Worker
    // during bootstrap can be killed through its birth-time tree handle.
    thread::Builder::new()
        .name("browser-handshake".into())
        .spawn(move || {
            if writeln!(stdin, "{config}").is_err() {
                return;
            }
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            if reader.by_ref().take(4096).read_line(&mut line).is_err() {
                return;
            }
            let Ok(value) = serde_json::from_str::<Value>(&line) else {
                return;
            };
            let Some(port) = value["port"]
                .as_u64()
                .and_then(|n| u16::try_from(n).ok())
                .filter(|p| *p != 0)
            else {
                return;
            };
            if tx.send((port, stdin)).is_ok() {
                // Never log protocol data or let a full diagnostic pipe block Node.
                let _ = std::io::copy(&mut reader, &mut std::io::sink());
            }
        })
        .map_err(|_| GONE)?;
    let deadline = Instant::now() + Duration::from_secs(10);
    let port = loop {
        if !running(pool, worker_id) {
            return Ok(());
        }
        if Instant::now() >= deadline || child.try_wait().map_err(|_| GONE)?.is_some() {
            return Err(GONE);
        }
        match rx.recv_timeout(Duration::from_millis(100)) {
            Ok((port, stdin)) => {
                child.stdin = Some(stdin);
                break port;
            }
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(_) => return Err(GONE),
        }
    };
    let endpoint = Endpoint {
        port,
        token,
        client: crate::local_http::blocking_builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| GONE)?,
    };
    if !endpoint.healthy() {
        return Err(GONE);
    }
    {
        let mut state = pool.lock();
        let group = state.groups.get_mut(worker_id).ok_or(GONE)?;
        if group.phase != Phase::Starting {
            return Ok(());
        }
        group.endpoint = Some(endpoint.clone());
        group.phase = Phase::Ready;
        pool.changed.notify_all();
    }
    crate::ulog_info!(
        "[browser-worker] instance={} phase=ready headless={}",
        worker_id,
        headless
    );
    let mut misses = 0;
    let mut probe = Instant::now();
    loop {
        if child.try_wait().map_err(|_| GONE)?.is_some() {
            return Err(GONE);
        }
        let targets = {
            let mut state = pool.lock();
            let empty = state.occupancy(worker_id) == 0;
            let group = state.groups.get_mut(worker_id).ok_or(GONE)?;
            if group.phase == Phase::Stopping || (empty && group.idle_since.elapsed() >= IDLE) {
                group.phase = Phase::Stopping;
                break;
            }
            let inspect = probe.elapsed() >= Duration::from_secs(2);
            let targets = if inspect {
                state
                    .slots
                    .values()
                    .filter(|slot| slot.assignment.worker_id == worker_id && !slot.retiring)
                    .map(|slot| slot.assignment.clone())
                    .collect::<Vec<_>>()
            } else {
                vec![]
            };
            if !inspect {
                drop(pool.changed.wait_timeout(state, Duration::from_millis(250)));
                continue;
            }
            targets
        };
        probe = Instant::now();
        if endpoint.healthy() {
            misses = 0;
        } else {
            misses += 1;
            if misses >= 3 {
                return Err(GONE);
            }
        }
        for a in targets {
            if !(pool.current)(&a.owner)
                || (a.owner.diagnostic.is_some() && a.created.elapsed() > DIAGNOSTIC_TTL)
            {
                let manager = pool.clone();
                thread::spawn(move || {
                    let _ = manager.retire(&a);
                });
            }
        }
    }
    let _ = endpoint.post("drain", json!({}), CONTROL_TIMEOUT);
    Ok(())
}
